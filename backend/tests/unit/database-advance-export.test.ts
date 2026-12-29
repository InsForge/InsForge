import { beforeEach, describe, expect, test, vi } from 'vitest';

type QueryConfig = { text: string; values?: unknown[]; rowMode?: string };
type FakeTable = {
  createStatement: string;
  columns: string[];
  // Rows as node-postgres would parse them for SELECT *
  parsedRows: Record<string, unknown>[];
  // Rows as Postgres prints them with column::text
  textRows: (string | null)[][];
  totalRows?: number;
};

const { mockClient, mockPool, tables, sent } = vi.hoisted(() => {
  const tables: Record<string, FakeTable> = {};
  const sent: QueryConfig[] = [];

  const tableFrom = (sql: string, params: unknown[] | undefined): FakeTable | undefined => {
    const quoted = /FROM "([^"]+)"/.exec(sql)?.[1] ?? /FROM ([a-z_][a-z0-9_]*)\b/.exec(sql)?.[1];
    const name = quoted ?? (typeof params?.[0] === 'string' ? params[0].replace(/"/g, '') : '');
    return tables[name];
  };

  const query = vi.fn(async (textOrConfig: string | QueryConfig, params?: unknown[]) => {
    const config: QueryConfig =
      typeof textOrConfig === 'string' ? { text: textOrConfig, values: params } : textOrConfig;
    sent.push(config);
    const sql = config.text;
    const values = config.values;

    if (sql.includes('information_schema.columns')) {
      const table = tables[String(values?.[0])];
      return { rows: table ? [{ create_statement: table.createStatement }] : [] };
    }
    if (sql.includes('pg_catalog.pg_attribute') && sql.includes('attname')) {
      const table = tableFrom('', values);
      return { rows: (table?.columns ?? []).map((attname) => ({ attname })) };
    }
    if (sql.startsWith('SELECT COUNT(*)')) {
      const table = tableFrom(sql, values);
      return { rows: [{ count: String(table?.totalRows ?? table?.parsedRows.length ?? 0) }] };
    }
    if (sql.startsWith('SELECT *')) {
      const table = tableFrom(sql, values);
      const limit = typeof values?.[0] === 'number' ? values[0] : undefined;
      return { rows: (table?.parsedRows ?? []).slice(0, limit) };
    }
    if (sql.startsWith('SELECT ') && sql.includes('::text')) {
      const table = tableFrom(sql, values);
      const limit = typeof values?.[0] === 'number' ? values[0] : undefined;
      const rows = (table?.textRows ?? []).slice(0, limit);
      if (config.rowMode === 'array') {
        return { rows };
      }
      return {
        rows: rows.map((r) => Object.fromEntries(r.map((v, i) => [table?.columns[i] ?? i, v]))),
      };
    }
    return { rows: [] };
  });

  const mockClient = { query, release: vi.fn() };
  const mockPool = { connect: vi.fn(async () => mockClient) };
  return { mockClient, mockPool, tables, sent };
});

vi.mock('../../src/infra/database/database.manager', () => ({
  DatabaseManager: {
    getInstance: () => ({
      getPool: () => mockPool,
    }),
  },
}));

vi.mock('../../src/utils/logger', () => ({
  default: {
    debug: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
  },
}));

import { DatabaseAdvanceService } from '../../src/services/database/database-advance.service';

const service = DatabaseAdvanceService.getInstance();

async function exportSql(tableNames: string[], rowLimit?: number): Promise<string> {
  const result = await service.exportDatabase(
    tableNames,
    'sql',
    true,
    false,
    false,
    false,
    rowLimit
  );
  return result.data as string;
}

function insertLines(sql: string): string[] {
  return sql.split('\n').filter((line) => line.startsWith('INSERT INTO'));
}

const typedColumns = [
  'id',
  'userId',
  'payload',
  'taken_at',
  'born_on',
  'wait',
  'tags',
  'location',
  'doc',
  'ratio',
  'note',
];

describe('DatabaseAdvanceService.exportDatabase - SQL values', () => {
  beforeEach(() => {
    sent.length = 0;
    mockClient.query.mockClear();
    for (const key of Object.keys(tables)) {
      delete tables[key];
    }
  });

  test('writes every value as the text Postgres prints for it', async () => {
    tables.typed = {
      createStatement: 'CREATE TABLE IF NOT EXISTS typed ("id" integer);',
      columns: typedColumns,
      parsedRows: [
        {
          id: 1,
          userId: 'u1',
          payload: Buffer.from([1, 2, 255]),
          taken_at: new Date('2024-01-02T03:04:05.123Z'),
          born_on: new Date(2024, 0, 2),
          wait: { days: 1, hours: 2 },
          tags: ['a', 'b c'],
          location: { x: 1, y: 2 },
          doc: 'str',
          ratio: Infinity,
          note: "O'Reilly \\ path",
        },
        {
          id: 2,
          userId: 'u2',
          payload: null,
          taken_at: null,
          born_on: null,
          wait: null,
          tags: [],
          location: null,
          doc: null,
          ratio: NaN,
          note: '',
        },
        {
          id: 3,
          userId: 'u3',
          payload: null,
          taken_at: null,
          born_on: null,
          wait: null,
          tags: null,
          location: null,
          doc: { n: 12345678901234567000 },
          ratio: -Infinity,
          note: null,
        },
        {
          id: 4,
          userId: 'u4',
          payload: null,
          taken_at: null,
          born_on: null,
          wait: null,
          tags: null,
          location: null,
          doc: 42,
          ratio: 1.5,
          note: null,
        },
      ],
      textRows: [
        [
          '1',
          'u1',
          '\\x0102ff',
          '2024-01-02 03:04:05.123456+00',
          '2024-01-02',
          '1 day 02:00:00',
          '{a,"b c"}',
          '(1,2)',
          '"str"',
          'Infinity',
          "O'Reilly \\ path",
        ],
        ['2', 'u2', null, null, null, null, '{}', null, 'null', 'NaN', ''],
        [
          '3',
          'u3',
          null,
          null,
          null,
          null,
          null,
          null,
          '{"n": 12345678901234567890}',
          '-Infinity',
          null,
        ],
        ['4', 'u4', null, null, null, null, null, null, '42', '1.5', null],
      ],
    };

    const sql = await exportSql(['typed']);

    const cols =
      '(id, "userId", payload, taken_at, born_on, wait, tags, location, doc, ratio, note)';
    expect(insertLines(sql)).toEqual([
      `INSERT INTO typed ${cols} VALUES ('1', 'u1', E'\\\\x0102ff', '2024-01-02 03:04:05.123456+00', '2024-01-02', '1 day 02:00:00', '{a,"b c"}', '(1,2)', '"str"', 'Infinity', E'O''Reilly \\\\ path');`,
      `INSERT INTO typed ${cols} VALUES ('2', 'u2', NULL, NULL, NULL, NULL, '{}', NULL, 'null', 'NaN', '');`,
      `INSERT INTO typed ${cols} VALUES ('3', 'u3', NULL, NULL, NULL, NULL, NULL, NULL, '{"n": 12345678901234567890}', '-Infinity', NULL);`,
      `INSERT INTO typed ${cols} VALUES ('4', 'u4', NULL, NULL, NULL, NULL, NULL, NULL, '42', '1.5', NULL);`,
    ]);
  });

  test('selects each column as text, in table order, quoted when needed', async () => {
    tables.typed = {
      createStatement: 'CREATE TABLE IF NOT EXISTS typed ();',
      columns: ['id', 'userId', 'select'],
      parsedRows: [{ id: 1, userId: 'a', select: 'b' }],
      textRows: [['1', 'a', 'b']],
    };

    await exportSql(['typed']);

    const columnLookup = sent.find((q) => q.text.startsWith('SELECT attname'));
    expect(columnLookup?.text).toContain('attrelid = $1::regclass');
    expect(columnLookup?.text).toContain('NOT attisdropped');
    expect(columnLookup?.text).toContain('ORDER BY attnum');
    expect(columnLookup?.values).toEqual(['typed']);

    const dataQuery = sent.find((q) => q.text.includes('::text') && q.text.startsWith('SELECT '));
    expect(dataQuery?.text).toBe('SELECT id::text, "userId"::text, "select"::text FROM typed');
    expect(dataQuery?.rowMode).toBe('array');
    expect(sent.some((q) => q.text.startsWith('SELECT * FROM'))).toBe(false);
  });

  test('keeps rowLimit and the truncation warning', async () => {
    tables.big = {
      createStatement: 'CREATE TABLE IF NOT EXISTS big (id integer);',
      columns: ['id'],
      parsedRows: [{ id: 1 }, { id: 2 }, { id: 3 }],
      textRows: [['1'], ['2'], ['3']],
    };

    const sql = await exportSql(['big'], 2);

    const dataQuery = sent.find((q) => q.text.includes('::text') && q.text.startsWith('SELECT '));
    expect(dataQuery?.text).toBe('SELECT id::text FROM big LIMIT $1');
    expect(dataQuery?.values).toEqual([2]);
    expect(sql).toContain(
      '-- WARNING: Table contains 3 rows, but only 2 rows exported due to row limit\n-- Data for table: big\n'
    );
    expect(insertLines(sql)).toEqual([
      "INSERT INTO big (id) VALUES ('1');",
      "INSERT INTO big (id) VALUES ('2');",
    ]);
  });

  test('writes no data section for an empty table', async () => {
    tables.empty = {
      createStatement: 'CREATE TABLE IF NOT EXISTS empty (id integer);',
      columns: ['id'],
      parsedRows: [],
      textRows: [],
    };

    const sql = await exportSql(['empty']);

    expect(sql).toContain('CREATE TABLE IF NOT EXISTS empty (id integer);');
    expect(sql).not.toContain('-- Data for table');
    expect(insertLines(sql)).toEqual([]);
  });

  test('JSON format still returns the rows node-postgres parses', async () => {
    const row = { id: 1, tags: ['a'], doc: { k: 'v' } };
    tables.typed = {
      createStatement: '',
      columns: ['id', 'tags', 'doc'],
      parsedRows: [row],
      textRows: [['1', '{a}', '{"k": "v"}']],
    };

    const result = await service.exportDatabase(['typed'], 'json', true);
    const content = result.data as unknown as { tables: Record<string, { rows: unknown[] }> };

    expect(content.tables.typed.rows).toEqual([row]);
    expect(sent.some((q) => q.text === 'SELECT * FROM typed')).toBe(true);
    expect(sent.some((q) => q.text.includes('::text') && q.text.startsWith('SELECT '))).toBe(false);
  });
});

describe('DatabaseAdvanceService.exportDatabase - SQL CREATE TABLE', () => {
  beforeEach(() => {
    sent.length = 0;
  });

  test('builds columns from the full type and quoted names, in column order', async () => {
    tables.typed = {
      createStatement: 'CREATE TABLE IF NOT EXISTS typed ("userId" text);',
      columns: ['userId'],
      parsedRows: [],
      textRows: [],
    };

    const sql = await exportSql(['typed']);

    const schemaQuery = sent.find((q) => q.text.includes('information_schema.columns'));
    const text = schemaQuery?.text ?? '';
    expect(text).toContain('quote_ident(c.table_name)');
    expect(text).toContain('quote_ident(c.column_name)');
    expect(text).toContain('format_type(a.atttypid, a.atttypmod)');
    expect(text).toContain('ORDER BY c.ordinal_position');
    expect(text).not.toMatch(/\bELSE data_type\b/);
    expect(schemaQuery?.values).toEqual(['typed']);
    expect(sql).toContain('-- Table: typed\nCREATE TABLE IF NOT EXISTS typed ("userId" text);\n');
  });
});
