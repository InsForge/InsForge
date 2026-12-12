import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockGetSecretByKey, mockPool } = vi.hoisted(() => ({
  mockGetSecretByKey: vi.fn(),
  mockPool: {
    query: vi.fn(),
    connect: vi.fn(),
  },
}));

vi.mock('../../src/infra/database/database.manager', () => ({
  DatabaseManager: {
    getInstance: () => ({
      getPool: () => mockPool,
    }),
  },
}));

vi.mock('../../src/services/secrets/secret.service', () => ({
  SecretService: {
    getInstance: () => ({
      getSecretByKey: mockGetSecretByKey,
    }),
  },
}));

import { maskPaymentSecret } from '../../src/services/payments/helpers';
import { RazorpayConfigService } from '../../src/services/payments/razorpay/config.service';
import { StripeConfigService } from '../../src/services/payments/stripe/config.service';

describe('payment config masking', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('masks secret strings without exposing leading secret characters', () => {
    expect(maskPaymentSecret('short')).toBe('****');
    expect(maskPaymentSecret('12345678')).toBe('****');
    expect(maskPaymentSecret('whsec_super_secret_abcd')).toBe('****abcd');
  });

  it('returns masked Stripe keys from StripeConfigService.getConfig()', async () => {
    const rawTestKey = 'sk_test_9988776655443322';
    const rawLiveKey = 'sk_live_1122334455667788';
    mockGetSecretByKey.mockImplementation(async (key: string) => {
      if (key === 'STRIPE_TEST_SECRET_KEY') return rawTestKey;
      if (key === 'STRIPE_LIVE_SECRET_KEY') return rawLiveKey;
      return null;
    });

    const config = await StripeConfigService.getInstance().getConfig();
    expect(config).toEqual({
      keys: [
        { environment: 'test', value: 'sk_test_****3322' },
        { environment: 'live', value: 'sk_live_****7788' },
      ],
    });
    expect(JSON.stringify(config)).not.toContain(rawTestKey);
    expect(JSON.stringify(config)).not.toContain(rawLiveKey);
  });

  it('returns null for unconfigured Stripe environments', async () => {
    mockGetSecretByKey.mockResolvedValue(null);

    await expect(StripeConfigService.getInstance().getConfig()).resolves.toEqual({
      keys: [
        { environment: 'test', value: null },
        { environment: 'live', value: null },
      ],
    });
  });

  it('returns masked Razorpay api_key, api_secret, and webhook_secret from RazorpayConfigService.getKeyConfig()', async () => {
    const rawTestId = 'rzp_test_keyid_1234';
    const rawTestSecret = 'rzp_secret_value_5678';
    const rawTestWebhook = 'whsec_razorpay_secret_9012';

    mockGetSecretByKey.mockImplementation(async (key: string) => {
      if (key === 'RAZORPAY_TEST_KEY_ID') return rawTestId;
      if (key === 'RAZORPAY_TEST_KEY_SECRET') return rawTestSecret;
      if (key === 'RAZORPAY_TEST_WEBHOOK_SECRET') return rawTestWebhook;
      return null;
    });

    const keys = await RazorpayConfigService.getInstance().getKeyConfig();
    expect(keys).toEqual([
      { environment: 'test', keyType: 'api_key', value: 'rzp_test_****1234' },
      { environment: 'test', keyType: 'api_secret', value: '****5678' },
      { environment: 'test', keyType: 'webhook_secret', value: '****9012' },
      { environment: 'live', keyType: 'api_key', value: null },
      { environment: 'live', keyType: 'api_secret', value: null },
      { environment: 'live', keyType: 'webhook_secret', value: null },
    ]);
    const serialized = JSON.stringify(keys);
    expect(serialized).not.toContain(rawTestId);
    expect(serialized).not.toContain(rawTestSecret);
    expect(serialized).not.toContain(rawTestWebhook);
  });
});
