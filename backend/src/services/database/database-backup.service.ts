import { spawn } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import {
  ERROR_CODES,
  type CreateDatabaseBackupRequest,
  type DatabaseBackup,
  type DatabaseBackupsResponse,
  type DatabaseBackupConfigResponse,
  type UpdateDatabaseBackupConfig,
} from '@insforge/shared-schemas';
import { AppError, isPgErrorLike } from '@/utils/errors.js';
import { DatabaseManager } from '@/infra/database/database.manager.js';
import { appConfig } from '@/infra/config/app.config.js';
import { S3StorageProvider } from '@/providers/storage/s3.provider.js';
import { assertValidBackupCron, computeNextBackupAt, isScheduledBackupDue } from './helpers.js';
import logger from '@/utils/logger.js';

// Internal artifact bucket, mirroring the `_deployments` convention. With S3
// configured the archive lands under `<appKey>/_database_backups/<key>`;
// otherwise it is written to `<STORAGE_DIR>/_database_backups/<key>`.
const BACKUP_BUCKET = '_database_backups';
const MAX_STDERR_LENGTH = 4000;
const RESTORE_APPLICATION_NAME = 'insforge-backup-restore';
const RESTORE_LOCK_POLL_INTERVAL_MS = 5_000;
const RESTORE_LOCK_WAIT_TIMEOUT_MS = 30_000;
const SCHEDULER_TICK_MS = 60_000;

const BACKUP_COLUMNS = `
  id,
  name,
  trigger_source AS "triggerSource",
  status,
  size_bytes::float8 AS "sizeBytes",
  error_message AS "errorMessage",
  created_at AS "createdAt",
  completed_at AS "completedAt",
  created_by AS "createdBy"
`;

interface BackupRow extends DatabaseBackup {
  storageKey?: string | null;
}

interface BackupConfigRow {
  enabled: boolean;
  cronSchedule: string;
  retentionDays: number | null;
  scheduleAnchorAt: Date | string;
}

const BACKUP_CONFIG_COLUMNS = `
  backup_enabled AS "enabled",
  backup_cron_schedule AS "cronSchedule",
  backup_retention_days AS "retentionDays",
  backup_schedule_anchor AS "scheduleAnchorAt"
`;

function toDateOrNull(value: unknown): Date | null {
  if (value instanceof Date) {
    return value;
  }
  if (typeof value === 'string') {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  return null;
}

function toIsoString(value: unknown): string | null {
  if (value instanceof Date) {
    return value.toISOString();
  }
  return typeof value === 'string' ? value : null;
}

function serializeBackup(row: BackupRow): DatabaseBackup {
  return {
    id: row.id,
    name: row.name,
    triggerSource: row.triggerSource,
    status: row.status,
    sizeBytes: row.sizeBytes,
    errorMessage: row.errorMessage,
    createdAt: toIsoString(row.createdAt) ?? row.createdAt,
    completedAt: toIsoString(row.completedAt),
    createdBy: row.createdBy,
    expiresAt: toIsoString(row.expiresAt),
  };
}

export class DatabaseBackupService {
  private static instance: DatabaseBackupService;
  private dbManager = DatabaseManager.getInstance();
  private s3Provider: S3StorageProvider | null = null;
  private activeBackupId: string | null = null;
  // Reserved synchronously before the first await in createBackup so two
  // overlapping requests cannot both pass the concurrency guard.
  private backupInFlight = false;
  private restoreInProgress = false;
  private metadataMutationsInFlight = 0;
  private schedulerTimer: NodeJS.Timeout | null = null;

  private constructor() {
    if (appConfig.storage.s3Bucket) {
      this.s3Provider = new S3StorageProvider(
        appConfig.storage.s3Bucket,
        appConfig.storage.appKey,
        appConfig.storage.s3Region
      );
      void this.s3Provider.initialize();
    }
  }

  public static getInstance(): DatabaseBackupService {
    if (!DatabaseBackupService.instance) {
      DatabaseBackupService.instance = new DatabaseBackupService();
    }
    return DatabaseBackupService.instance;
  }

  async listBackups(): Promise<DatabaseBackupsResponse> {
    await this.failInterruptedBackups();

    // expiresAt mirrors the retention prune criteria: scheduled non-running
    // rows age out created_at + retention; NULL retention means never.
    const result = await this.dbManager.getPool().query(`
      SELECT ${BACKUP_COLUMNS},
        CASE
          WHEN trigger_source = 'scheduled' AND status <> 'running' THEN
            created_at + make_interval(days =>
              (SELECT backup_retention_days FROM system.database_config LIMIT 1))
          ELSE NULL
        END AS "expiresAt"
      FROM system.database_backups
      ORDER BY created_at DESC
    `);

    return { backups: (result.rows as BackupRow[]).map(serializeBackup) };
  }

  async createBackup(
    input: CreateDatabaseBackupRequest,
    createdBy: string | null,
    triggerSource: DatabaseBackup['triggerSource'] = 'manual'
  ): Promise<DatabaseBackup> {
    this.assertNoRestoreInProgress();
    if (this.backupInFlight) {
      throw new AppError(
        'Another backup is already running. Try again once it finishes.',
        409,
        ERROR_CODES.DATABASE_CONSTRAINT_VIOLATION
      );
    }
    this.backupInFlight = true;

    let row: BackupRow;
    try {
      const result = await this.dbManager.getPool().query(
        `
          INSERT INTO system.database_backups (name, trigger_source, status, created_by)
          VALUES ($1, $3, 'running', $2)
          RETURNING ${BACKUP_COLUMNS}
        `,
        [input.name ?? null, createdBy, triggerSource]
      );
      row = result.rows[0] as BackupRow;
    } catch (error) {
      this.backupInFlight = false;
      if (isPgErrorLike(error) && error.code === '23505') {
        throw new AppError(
          'A backup with this name already exists.',
          409,
          ERROR_CODES.DATABASE_DUPLICATE
        );
      }
      throw error;
    }

    this.activeBackupId = row.id;
    void this.runBackup(row.id, triggerSource)
      .catch((error: unknown) => {
        logger.error('Database backup failed', {
          backupId: row.id,
          error: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => {
        this.activeBackupId = null;
        this.backupInFlight = false;
      });

    return serializeBackup(row);
  }

  async renameBackup(id: string, name: string | null): Promise<DatabaseBackup> {
    this.assertNoRestoreInProgress();
    this.metadataMutationsInFlight += 1;
    try {
      const result = await this.dbManager.getPool().query(
        `
          UPDATE system.database_backups
          SET name = $2
          WHERE id = $1
          RETURNING ${BACKUP_COLUMNS}
        `,
        [id, name]
      );

      if (result.rows.length === 0) {
        throw new AppError('Backup not found.', 404, ERROR_CODES.DATABASE_NOT_FOUND);
      }

      return serializeBackup(result.rows[0] as BackupRow);
    } catch (error) {
      if (isPgErrorLike(error) && error.code === '23505') {
        throw new AppError(
          'A backup with this name already exists.',
          409,
          ERROR_CODES.DATABASE_DUPLICATE
        );
      }
      throw error;
    } finally {
      this.metadataMutationsInFlight -= 1;
    }
  }

  async deleteBackup(id: string): Promise<void> {
    this.assertNoRestoreInProgress();
    this.metadataMutationsInFlight += 1;
    try {
      const backup = await this.getBackupRow(id);

      if (backup.status === 'running' && backup.id === this.activeBackupId) {
        throw new AppError(
          'This backup is still running and cannot be deleted yet.',
          409,
          ERROR_CODES.DATABASE_CONSTRAINT_VIOLATION
        );
      }

      await this.dbManager
        .getPool()
        .query(`DELETE FROM system.database_backups WHERE id = $1`, [id]);

      if (backup.storageKey) {
        try {
          await this.deleteArtifact(backup.storageKey);
        } catch (error) {
          logger.warn('Failed to delete backup artifact', {
            backupId: id,
            storageKey: backup.storageKey,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    } finally {
      this.metadataMutationsInFlight -= 1;
    }
  }

  /**
   * Restores the database from a completed backup archive.
   *
   * The dump contains every schema, including system.database_backups itself,
   * so the current metadata rows are snapshotted first and written back after
   * the restore — otherwise restoring an old backup would resurrect deleted
   * backups and drop newer ones while their archives still exist.
   *
   * pg_restore runs with --single-transaction so a failed restore rolls back
   * and leaves the database untouched.
   */
  async restoreBackup(id: string): Promise<void> {
    if (this.restoreInProgress) {
      throw new AppError(
        'Another restore is already in progress.',
        409,
        ERROR_CODES.DATABASE_CONSTRAINT_VIOLATION
      );
    }
    if (this.backupInFlight) {
      throw new AppError(
        'A backup is currently running. Try again once it finishes.',
        409,
        ERROR_CODES.DATABASE_CONSTRAINT_VIOLATION
      );
    }
    if (this.metadataMutationsInFlight > 0) {
      throw new AppError(
        'A backup is being renamed or deleted. Try again in a moment.',
        409,
        ERROR_CODES.DATABASE_CONSTRAINT_VIOLATION
      );
    }

    // Reserve synchronously, before any await, so two overlapping restore
    // requests cannot both pass the guards above.
    this.restoreInProgress = true;
    try {
      const backup = await this.getBackupRow(id);
      if (backup.status !== 'completed' || !backup.storageKey) {
        throw new AppError(
          'This backup is not restorable. Only completed backups can be restored.',
          409,
          ERROR_CODES.DATABASE_CONSTRAINT_VIOLATION
        );
      }

      const pool = this.dbManager.getPool();
      const snapshot = await pool.query(
        `SELECT id, name, trigger_source, status, storage_key, size_bytes,
                error_message, created_by, completed_at, created_at, updated_at
         FROM system.database_backups`
      );
      // The dump also contains system.database_config, so an old archive
      // would silently revert the operator's current backup schedule —
      // snapshot it for the same write-back treatment as the metadata above.
      const configSnapshot = await this.getBackupConfigRow();

      // Do NOT pg_terminate_backend other sessions here: that kills the
      // backend's own long-lived clients (realtime LISTEN, pool) and crashes
      // the process. Idle connections hold no table locks, so pg_restore can
      // acquire what it needs; if something does hold a lock, the
      // single-transaction restore fails and rolls back instead.
      const artifact = await this.openArtifactStream(backup.storageKey);
      const watchdog = this.startRestoreLockWatchdog();
      try {
        await this.runPgTool(
          'pg_restore',
          ['--clean', '--if-exists', '--single-transaction', '-d', appConfig.database.name],
          artifact
        );
      } catch (error) {
        if (watchdog.wasTriggered()) {
          throw new AppError(
            `Restore aborted after waiting more than ${RESTORE_LOCK_WAIT_TIMEOUT_MS / 1000}s for a database lock. Close open transactions and long-running queries, then retry.`,
            409,
            ERROR_CODES.DATABASE_CONSTRAINT_VIOLATION
          );
        }
        throw error;
      } finally {
        watchdog.stop();
      }

      // Signing in needs this column, and a backup from before migration 068 has just removed
      // it. The migration itself runs again at the next start and then changes nothing. The
      // timeout covers both statements because one query string is one transaction.
      const schemaError = await pool
        .query(
          `SELECT set_config('lock_timeout', '${RESTORE_LOCK_WAIT_TIMEOUT_MS}', true);
           ALTER TABLE auth.users
             ADD COLUMN IF NOT EXISTS session_version INTEGER NOT NULL DEFAULT 0`
        )
        .then(
          () => undefined,
          (error: unknown) => error
        );

      await this.writeBackMetadataSnapshot(
        snapshot.rows as Record<string, unknown>[],
        configSnapshot
      );
      await pool.query(`NOTIFY pgrst, 'reload schema';`).catch((error: unknown) => {
        logger.warn('Failed to notify PostgREST after restore', {
          error: error instanceof Error ? error.message : String(error),
        });
      });

      DatabaseManager.clearColumnTypeCache();
      if (schemaError) {
        logger.error('Could not bring auth.users up to date after restore', {
          backupId: id,
          error: schemaError instanceof Error ? schemaError.message : String(schemaError),
        });
        throw new AppError(
          'The backup was restored, but its database schema could not be brought up to date. Restart the backend to finish, or users may not be able to sign in.',
          500,
          ERROR_CODES.INTERNAL_ERROR
        );
      }
      logger.info('Database restore completed', { backupId: id });
    } finally {
      this.restoreInProgress = false;
    }
  }

  async getBackupConfig(): Promise<DatabaseBackupConfigResponse> {
    const row = await this.getBackupConfigRow();
    if (!row) {
      // The migration seeds the singleton row; a missing row means migrations
      // have not run against this database yet.
      throw new AppError(
        'Backup configuration is not initialized.',
        500,
        ERROR_CODES.DATABASE_INTERNAL_ERROR
      );
    }
    return this.serializeBackupConfig(row);
  }

  async updateBackupConfig(
    patch: UpdateDatabaseBackupConfig
  ): Promise<DatabaseBackupConfigResponse> {
    if (patch.cronSchedule !== undefined) {
      assertValidBackupCron(patch.cronSchedule);
    }

    // A restore's config write-back would clobber a concurrent update (and
    // the update would corrupt the restore snapshot), so serialize exactly
    // like the rename/delete metadata mutations.
    this.assertNoRestoreInProgress();
    this.metadataMutationsInFlight += 1;
    try {
      // Enabling must never leave an unparseable stored cron active. Only
      // reachable through out-of-band writes, but cheap to keep invariant.
      if (patch.enabled === true && patch.cronSchedule === undefined) {
        const current = await this.getBackupConfigRow();
        if (current) {
          assertValidBackupCron(current.cronSchedule);
        }
      }

      return await this.applyBackupConfigPatch(patch);
    } finally {
      this.metadataMutationsInFlight -= 1;
    }
  }

  private async applyBackupConfigPatch(
    patch: UpdateDatabaseBackupConfig
  ): Promise<DatabaseBackupConfigResponse> {
    const result = await this.dbManager.getPool().query(
      `
        UPDATE system.database_config
        SET backup_enabled = COALESCE($1::boolean, backup_enabled),
            backup_cron_schedule = COALESCE($2::text, backup_cron_schedule),
            backup_retention_days = CASE WHEN $3::boolean THEN $4::integer ELSE backup_retention_days END,
            -- The due-ness anchor moves only when scheduling itself changes;
            -- an unrelated edit (e.g. retention) must not swallow a cron fire
            -- that has not been attempted yet.
            backup_schedule_anchor = CASE
              WHEN ($1::boolean IS NOT NULL AND $1::boolean IS DISTINCT FROM backup_enabled)
                OR ($2::text IS NOT NULL AND $2::text IS DISTINCT FROM backup_cron_schedule)
              THEN NOW()
              ELSE backup_schedule_anchor
            END,
            updated_at = NOW()
        RETURNING ${BACKUP_CONFIG_COLUMNS}
      `,
      [
        patch.enabled ?? null,
        patch.cronSchedule ?? null,
        patch.retentionDays !== undefined,
        patch.retentionDays ?? null,
      ]
    );

    const row = result.rows[0] as BackupConfigRow | undefined;
    if (!row) {
      throw new AppError(
        'Backup configuration is not initialized.',
        500,
        ERROR_CODES.DATABASE_INTERNAL_ERROR
      );
    }

    logger.info('Database backup config updated', {
      enabled: row.enabled,
      cronSchedule: row.cronSchedule,
      retentionDays: row.retentionDays,
    });
    return this.serializeBackupConfig(row);
  }

  /**
   * Evaluates the schedule roughly once a minute in-process. Due-ness is
   * derived from persisted state (last scheduled attempt vs the most recent
   * cron fire time), not from timer continuity, so backups missed while the
   * server was down run shortly after startup.
   */
  startScheduler(): void {
    if (this.schedulerTimer) {
      return;
    }
    this.schedulerTimer = setInterval(() => {
      void this.runScheduledBackupIfDue();
    }, SCHEDULER_TICK_MS);
    // Never keep the process alive just for the scheduler.
    this.schedulerTimer.unref();
    void this.runScheduledBackupIfDue();
  }

  stopScheduler(): void {
    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
  }

  private async runScheduledBackupIfDue(): Promise<void> {
    try {
      if (this.backupInFlight || this.restoreInProgress) {
        // The due fire time stays newer than the last attempt, so the next
        // tick retries once the in-flight operation finishes.
        return;
      }

      const config = await this.getBackupConfigRow();
      if (!config?.enabled) {
        return;
      }

      const result = await this.dbManager.getPool().query(
        `SELECT MAX(created_at) AS "lastAttemptAt"
         FROM system.database_backups
         WHERE trigger_source = 'scheduled'`
      );

      const due = isScheduledBackupDue({
        cronSchedule: config.cronSchedule,
        now: new Date(),
        lastAttemptAt: toDateOrNull(result.rows[0]?.lastAttemptAt),
        scheduleAnchorAt: toDateOrNull(config.scheduleAnchorAt),
      });
      if (!due) {
        return;
      }

      logger.info('Starting scheduled database backup', { cronSchedule: config.cronSchedule });
      await this.createBackup({}, null, 'scheduled');
    } catch (error) {
      logger.error('Scheduled backup evaluation failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async pruneExpiredScheduledBackups(): Promise<void> {
    const config = await this.getBackupConfigRow();
    if (!config?.retentionDays) {
      return;
    }

    const result = await this.dbManager.getPool().query(
      `SELECT id, storage_key AS "storageKey" FROM system.database_backups
       WHERE trigger_source = 'scheduled'
         AND status <> 'running'
         AND created_at < NOW() - make_interval(days => $1)`,
      [config.retentionDays]
    );

    for (const row of result.rows as { id: string; storageKey: string | null }[]) {
      try {
        // Artifact first: if its deletion fails, the metadata row survives so
        // the next scheduled run retries — the reverse order would orphan the
        // artifact with nothing left to retry from. Artifact deletion is
        // idempotent on both backends, so a row-delete failure after this is
        // also retried safely.
        if (row.storageKey) {
          await this.deleteArtifact(row.storageKey);
        }
        await this.dbManager
          .getPool()
          .query(`DELETE FROM system.database_backups WHERE id = $1`, [row.id]);
        logger.info('Pruned expired scheduled backup', { backupId: row.id });
      } catch (error) {
        logger.warn('Failed to prune expired scheduled backup; will retry next run', {
          backupId: row.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  private async getBackupConfigRow(): Promise<BackupConfigRow | null> {
    const result = await this.dbManager
      .getPool()
      .query(`SELECT ${BACKUP_CONFIG_COLUMNS} FROM system.database_config LIMIT 1`);
    return (result.rows[0] as BackupConfigRow | undefined) ?? null;
  }

  private serializeBackupConfig(row: BackupConfigRow): DatabaseBackupConfigResponse {
    return {
      enabled: row.enabled,
      cronSchedule: row.cronSchedule,
      retentionDays: row.retentionDays,
      nextBackupAt: row.enabled ? computeNextBackupAt(row.cronSchedule) : null,
    };
  }

  /**
   * Bounds how long a restore may wait on a database lock. The dump preamble
   * replays `SET lock_timeout = 0`, overriding any client-side setting, so
   * this polls pg_stat_activity instead and terminates the restore session
   * once it has been continuously lock-waiting past the timeout — the
   * single-transaction restore then rolls back cleanly.
   */
  private startRestoreLockWatchdog(): { stop: () => void; wasTriggered: () => boolean } {
    let lockWaitStartedAt: number | null = null;
    let triggered = false;

    const timer = setInterval(() => {
      void (async () => {
        try {
          const result = await this.dbManager
            .getPool()
            .query(
              `SELECT pid, wait_event_type AS "waitEventType" FROM pg_stat_activity WHERE application_name = $1`,
              [RESTORE_APPLICATION_NAME]
            );
          const session = result.rows[0] as
            | { pid: number; waitEventType: string | null }
            | undefined;

          if (!session || session.waitEventType !== 'Lock') {
            lockWaitStartedAt = null;
            return;
          }

          lockWaitStartedAt = lockWaitStartedAt ?? Date.now();
          if (!triggered && Date.now() - lockWaitStartedAt > RESTORE_LOCK_WAIT_TIMEOUT_MS) {
            triggered = true;
            logger.warn('Terminating restore stuck waiting on a database lock', {
              pid: session.pid,
              waitedMs: Date.now() - lockWaitStartedAt,
            });
            await this.dbManager.getPool().query('SELECT pg_terminate_backend($1)', [session.pid]);
          }
        } catch {
          // Transient monitoring failures must never break the restore.
        }
      })();
    }, RESTORE_LOCK_POLL_INTERVAL_MS);
    timer.unref();

    return {
      stop: () => clearInterval(timer),
      wasTriggered: () => triggered,
    };
  }

  /**
   * Rewrites system.database_backups (and the backup schedule columns of
   * system.database_config) with the pre-restore snapshot. Retried because
   * the tables were just recreated by pg_restore; on final failure the
   * restore is still reported as successful and the stale state is logged
   * for the operator (it self-corrects on the next mutation).
   */
  private async writeBackMetadataSnapshot(
    rows: Record<string, unknown>[],
    configSnapshot: BackupConfigRow | null
  ): Promise<void> {
    const pool = this.dbManager.getPool();
    let lastError: unknown = null;

    for (let attempt = 1; attempt <= 3; attempt++) {
      const client = await pool.connect().catch((error: unknown) => {
        lastError = error;
        return null;
      });
      if (!client) {
        continue;
      }
      try {
        await client.query('BEGIN');
        await client.query('TRUNCATE system.database_backups');
        for (const row of rows) {
          await client.query(
            `INSERT INTO system.database_backups
               (id, name, trigger_source, status, storage_key, size_bytes,
                error_message, created_by, completed_at, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
            [
              row.id,
              row.name,
              row.trigger_source,
              row.status,
              row.storage_key,
              row.size_bytes,
              row.error_message,
              row.created_by,
              row.completed_at,
              row.created_at,
              row.updated_at,
            ]
          );
        }
        if (configSnapshot) {
          // An archive that predates the config table leaves the current row
          // untouched (pg_restore --clean only drops dumped objects), so this
          // UPDATE is correct for both old and new archives.
          await client.query(
            `UPDATE system.database_config
             SET backup_enabled = $1,
                 backup_cron_schedule = $2,
                 backup_retention_days = $3,
                 backup_schedule_anchor = $4`,
            [
              configSnapshot.enabled,
              configSnapshot.cronSchedule,
              configSnapshot.retentionDays,
              configSnapshot.scheduleAnchorAt,
            ]
          );
        }
        await client.query('COMMIT');
        return;
      } catch (error) {
        lastError = error;
        await client.query('ROLLBACK').catch(() => {});
      } finally {
        client.release();
      }
    }

    logger.error(
      'Failed to write back backup metadata after restore; the backups list reflects the archived state until the next backup operation.',
      { error: lastError instanceof Error ? lastError.message : String(lastError) }
    );
  }

  private async runBackup(
    id: string,
    triggerSource: DatabaseBackup['triggerSource']
  ): Promise<void> {
    // Suffix with the backup id: the timestamp alone has second resolution,
    // so two quick successive backups would otherwise share a key and the
    // second archive would overwrite the first.
    const storageKey = `${formatTimestamp(new Date())}_${id}.dump`;
    const tmpDir = await fs.mkdtemp(path.join(appConfig.storage.storageDir, '.backup-tmp-'));
    const tmpPath = path.join(tmpDir, storageKey);

    try {
      const out = createWriteStream(tmpPath);
      await this.runPgTool(
        'pg_dump',
        ['--format=custom', '-d', appConfig.database.name],
        undefined,
        out
      );

      const { size } = await fs.stat(tmpPath);
      await this.persistArtifact(tmpPath, storageKey, size);

      await this.dbManager.getPool().query(
        `
          UPDATE system.database_backups
          SET status = 'completed', storage_key = $2, size_bytes = $3, completed_at = NOW()
          WHERE id = $1
        `,
        [id, storageKey, size]
      );
      logger.info('Database backup completed', { backupId: id, storageKey, sizeBytes: size });

      if (triggerSource === 'scheduled') {
        // Runs while backupInFlight is still held, so a restore cannot start
        // mid-prune and clobber the metadata mutations.
        await this.pruneExpiredScheduledBackups().catch((error: unknown) => {
          logger.warn('Failed to prune expired scheduled backups', {
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }
    } catch (error) {
      // A failed row never gets a storage_key, so an artifact persisted just
      // before a late failure (e.g. the completed-status update) would be
      // orphaned — remove it best-effort.
      await this.deleteArtifact(storageKey).catch(() => {});

      const message = error instanceof Error ? error.message : String(error);
      await this.dbManager
        .getPool()
        .query(
          `UPDATE system.database_backups
           SET status = 'failed', error_message = $2
           WHERE id = $1`,
          [id, message.slice(0, MAX_STDERR_LENGTH)]
        )
        .catch(() => {});
      throw error;
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  private runPgTool(
    tool: 'pg_dump' | 'pg_restore',
    extraArgs: string[],
    stdin?: Readable,
    stdout?: NodeJS.WritableStream
  ): Promise<void> {
    const { host, port, user, password } = appConfig.database;
    const args = ['-h', host, '-p', String(port), '-U', user, '--no-password', ...extraArgs];

    const env: NodeJS.ProcessEnv = { ...process.env, PGPASSWORD: password };
    if (tool === 'pg_restore') {
      env.PGAPPNAME = RESTORE_APPLICATION_NAME;
    }

    return new Promise((resolve, reject) => {
      const child = spawn(tool, args, {
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      let stderr = '';
      child.stderr.on('data', (chunk: Buffer) => {
        if (stderr.length < MAX_STDERR_LENGTH) {
          stderr += chunk.toString();
        }
      });

      child.on('error', (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') {
          reject(
            new AppError(
              `${tool} is not available in the backend environment. Install the PostgreSQL client tools to enable database backups.`,
              500,
              ERROR_CODES.DATABASE_INTERNAL_ERROR
            )
          );
          return;
        }
        reject(error);
      });

      // Settle only after the process exits AND every pipe has flushed, so a
      // resolved promise guarantees the output stream is fully written. Pipe
      // failures are captured (not awaited) so a spawn failure — where 'close'
      // never fires — cannot leave an unhandled rejection.
      let exited = false;
      let exitCode: number | null = null;
      let pendingPipes = 0;
      let pipeError: unknown = null;

      const settle = () => {
        if (!exited || pendingPipes > 0) {
          return;
        }
        if (exitCode !== 0) {
          reject(
            new AppError(
              `${tool} exited with code ${exitCode ?? 'unknown'}: ${stderr.trim().slice(0, MAX_STDERR_LENGTH)}`,
              500,
              ERROR_CODES.DATABASE_INTERNAL_ERROR
            )
          );
          return;
        }
        if (pipeError) {
          reject(pipeError instanceof Error ? pipeError : new Error(String(pipeError)));
          return;
        }
        resolve();
      };

      const trackPipe = (pipe: Promise<void>) => {
        pendingPipes += 1;
        pipe
          .catch((error: unknown) => {
            pipeError = pipeError ?? error;
          })
          .finally(() => {
            pendingPipes -= 1;
            settle();
          });
      };

      if (stdin) {
        trackPipe(pipeline(stdin, child.stdin));
      } else {
        child.stdin.end();
      }
      if (stdout) {
        trackPipe(pipeline(child.stdout, stdout));
      } else {
        child.stdout.resume();
      }

      child.on('close', (code) => {
        exited = true;
        exitCode = code;
        settle();
      });
    });
  }

  /**
   * Mutating backup metadata while a restore is running would be clobbered
   * (or, for deletes, resurrected) by the post-restore snapshot write-back.
   */
  private assertNoRestoreInProgress(): void {
    if (this.restoreInProgress) {
      throw new AppError(
        'A restore is currently in progress. Try again once it finishes.',
        409,
        ERROR_CODES.DATABASE_CONSTRAINT_VIOLATION
      );
    }
  }

  private async getBackupRow(id: string): Promise<BackupRow> {
    const result = await this.dbManager.getPool().query(
      `
        SELECT ${BACKUP_COLUMNS}, storage_key AS "storageKey"
        FROM system.database_backups
        WHERE id = $1
      `,
      [id]
    );

    if (result.rows.length === 0) {
      throw new AppError('Backup not found.', 404, ERROR_CODES.DATABASE_NOT_FOUND);
    }

    return result.rows[0] as BackupRow;
  }

  /**
   * Backups left in 'running' state with no in-memory operation were
   * interrupted by a server restart; surface them as failed.
   */
  private async failInterruptedBackups(): Promise<void> {
    await this.dbManager.getPool().query(
      `
        UPDATE system.database_backups
        SET status = 'failed', error_message = 'Interrupted by a server restart.'
        WHERE status = 'running' AND id IS DISTINCT FROM $1
      `,
      [this.activeBackupId]
    );
    await this.cleanupStaleTmpDirs();
  }

  /**
   * A backup interrupted by a process exit never reaches its finally-cleanup,
   * leaving a partial dump in a `.backup-tmp-*` dir. With no backup in flight
   * on this single-instance server, any such dir is an orphan. Directory
   * mtime is NOT a safe liveness signal (appending to the dump file never
   * touches it), so the guard is the in-memory flag, checked again before
   * each removal in case a backup starts mid-sweep.
   */
  private async cleanupStaleTmpDirs(): Promise<void> {
    if (this.backupInFlight) {
      return;
    }
    try {
      const entries = await fs.readdir(appConfig.storage.storageDir);
      for (const name of entries.filter((n) => n.startsWith('.backup-tmp-'))) {
        if (this.backupInFlight) {
          return;
        }
        await fs
          .rm(path.join(appConfig.storage.storageDir, name), { recursive: true, force: true })
          .catch(() => {});
      }
    } catch {
      // The storage dir may not exist yet on a fresh install.
    }
  }

  private localArtifactPath(key: string): string {
    return path.join(appConfig.storage.storageDir, BACKUP_BUCKET, key);
  }

  private async persistArtifact(tmpPath: string, key: string, size: number): Promise<void> {
    if (this.s3Provider) {
      await this.s3Provider.putObjectStream(BACKUP_BUCKET, key, createReadStream(tmpPath), {
        contentType: 'application/octet-stream',
        contentLength: size,
      });
      return;
    }

    const target = this.localArtifactPath(key);
    await fs.mkdir(path.dirname(target), { recursive: true });
    // The temp dir lives on the same volume as STORAGE_DIR, so rename is atomic.
    await fs.rename(tmpPath, target);
  }

  private async openArtifactStream(key: string): Promise<Readable> {
    if (this.s3Provider) {
      const result = await this.s3Provider.getObjectStream(BACKUP_BUCKET, key);
      return result.body;
    }
    return createReadStream(this.localArtifactPath(key));
  }

  private async deleteArtifact(key: string): Promise<void> {
    if (this.s3Provider) {
      await this.s3Provider.deleteObject(BACKUP_BUCKET, key);
      return;
    }
    await fs.rm(this.localArtifactPath(key), { force: true });
  }
}

function formatTimestamp(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return (
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `_${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`
  );
}
