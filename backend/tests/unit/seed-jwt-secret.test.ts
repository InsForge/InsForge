import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockGetSecretByKey = vi.fn();
const mockCreateSecret = vi.fn();
const mockListSecrets = vi.fn();
const mockInitializeApiKey = vi.fn().mockResolvedValue('api-key');
const mockInitializeAnonKey = vi.fn().mockResolvedValue('anon_test');
const mockInitializeJwtKeyPair = vi
  .fn()
  .mockResolvedValue({ privateKey: 'priv-key', publicKey: 'pub-key', kid: 'kid-id' });
const mockIsCloudEnvironment = vi.fn();
const mockGetApiBaseUrl = vi.fn().mockReturnValue('https://api.example.com');
const mockClientQuery = vi.fn();
const mockClientRelease = vi.fn();
const mockConnect = vi.fn().mockResolvedValue({
  query: mockClientQuery,
  release: mockClientRelease,
});
const mockGetUserTables = vi.fn().mockResolvedValue([]);
const mockSeedStripeKeysFromEnv = vi.fn().mockResolvedValue(undefined);

vi.mock('../../src/services/secrets/secret.service.js', () => ({
  SecretService: {
    getInstance: () => ({
      getSecretByKey: mockGetSecretByKey,
      createSecret: mockCreateSecret,
      listSecrets: mockListSecrets,
      initializeApiKey: mockInitializeApiKey,
      initializeAnonKey: mockInitializeAnonKey,
      initializeJwtKeyPair: mockInitializeJwtKeyPair,
    }),
  },
}));

vi.mock('../../src/utils/environment.js', () => ({
  isCloudEnvironment: mockIsCloudEnvironment,
  getApiBaseUrl: mockGetApiBaseUrl,
}));

vi.mock('../../src/infra/database/database.manager.js', () => ({
  DatabaseManager: {
    getInstance: () => ({
      getPool: () => ({
        connect: mockConnect,
      }),
      getUserTables: mockGetUserTables,
    }),
  },
}));

vi.mock('../../src/services/payments/stripe/sync.service.js', () => ({
  StripeSyncService: {
    getInstance: () => ({
      seedStripeKeysFromEnv: mockSeedStripeKeysFromEnv,
    }),
  },
}));

vi.mock('../../src/services/auth/oauth-config.service.js', () => ({
  OAuthConfigService: {
    getInstance: () => ({
      getAllConfigs: vi.fn().mockResolvedValue([]),
      createConfig: vi.fn().mockResolvedValue(undefined),
    }),
  },
}));

vi.mock('../../src/services/auth/auth-config.service.js', () => ({
  AuthConfigService: {
    getInstance: () => ({
      getConfig: vi.fn().mockResolvedValue(null),
      updateConfig: vi.fn().mockResolvedValue(undefined),
    }),
  },
}));

vi.mock('../../src/utils/logger.js', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

describe('seedBackend secret initialization', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockClientQuery.mockResolvedValue({ rows: [] });
    mockGetUserTables.mockResolvedValue([]);
    mockListSecrets.mockResolvedValue([]);
    mockCreateSecret.mockResolvedValue(undefined);
    process.env.ROOT_ADMIN_USERNAME = 'admin';
    process.env.ROOT_ADMIN_PASSWORD = 'change-this-password';
    process.env.JWT_SECRET = 'jwt-secret';
  });

  afterEach(() => {
    delete process.env.OPENROUTER_API_KEY;
  });

  it('seeds INSFORGE_INTERNAL_URL in OSS environments', async () => {
    mockIsCloudEnvironment.mockReturnValue(false);
    mockGetSecretByKey.mockResolvedValue(null);

    const { seedBackend } = await import('../../src/utils/seed.js');

    await seedBackend();

    expect(mockCreateSecret).toHaveBeenCalledWith({
      key: 'INSFORGE_INTERNAL_URL',
      isReserved: true,
      value: 'http://insforge:7130',
    });
  });

  it('skips INSFORGE_INTERNAL_URL in cloud but still seeds JWT_SECRET when missing', async () => {
    mockIsCloudEnvironment.mockReturnValue(true);
    mockGetSecretByKey.mockImplementation(async (key: string) => {
      if (key === 'JWT_SECRET') {
        return null;
      }
      return null;
    });

    const { seedBackend } = await import('../../src/utils/seed.js');

    await seedBackend();

    expect(mockCreateSecret).not.toHaveBeenCalledWith(
      expect.objectContaining({ key: 'INSFORGE_INTERNAL_URL' })
    );
    expect(mockCreateSecret).toHaveBeenCalledWith({
      key: 'JWT_SECRET',
      isReserved: true,
      value: 'jwt-secret',
    });
  });

  it('logs the API key and anon key masked, never in full', async () => {
    const apiKey = 'ik_' + '0123456789abcdef'.repeat(4);
    const anonKey = 'anon_' + 'fedcba9876543210'.repeat(4);
    mockIsCloudEnvironment.mockReturnValue(false);
    mockGetSecretByKey.mockResolvedValue(null);
    mockInitializeApiKey.mockResolvedValueOnce(apiKey);
    mockInitializeAnonKey.mockResolvedValueOnce(anonKey);

    const { default: logger } = await import('../../src/utils/logger.js');
    const { seedBackend } = await import('../../src/utils/seed.js');

    await seedBackend();

    // Proves seedBackend reached the key lines instead of failing early
    expect(logger.info).toHaveBeenCalledWith('API key generated: ik_0...cdef');
    expect(logger.info).toHaveBeenCalledWith('Anon key generated: anon...3210');

    const logged = [logger.info, logger.warn, logger.error, logger.debug]
      .flatMap((fn) => vi.mocked(fn).mock.calls)
      .map((args) => JSON.stringify(args))
      .join('\n');
    expect(logged).not.toContain(apiKey);
    expect(logged).not.toContain(anonKey);
    expect(logged).not.toContain(apiKey.slice(4, -4));
    expect(logged).not.toContain(anonKey.slice(4, -4));
  });

  it('bootstraps a missing self-hosted OpenRouter API key from the environment', async () => {
    mockIsCloudEnvironment.mockReturnValue(false);
    mockGetSecretByKey.mockResolvedValue(null);
    mockListSecrets.mockResolvedValue([]);
    process.env.OPENROUTER_API_KEY = 'sk-or-env-bootstrap';

    const { seedBackend } = await import('../../src/utils/seed.js');

    await seedBackend();

    expect(mockCreateSecret).toHaveBeenCalledWith({
      key: 'OPENROUTER_API_KEY',
      value: 'sk-or-env-bootstrap',
      isReserved: true,
    });
  });
});
