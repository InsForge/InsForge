import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  handleCallback: vi.fn(),
  findOrCreateThirdPartyUser: vi.fn(),
}));

vi.mock('@/api/middlewares/auth.js', () => ({ verifyAdmin: vi.fn() }));
vi.mock('@/services/auth/auth.service.js', () => ({
  AuthService: {
    getInstance: () => ({ findOrCreateThirdPartyUser: mocks.findOrCreateThirdPartyUser }),
  },
}));
vi.mock('@/services/auth/auth-config.service.js', () => ({
  AuthConfigService: { getInstance: () => ({ validateRedirectUrl: async () => true }) },
}));
vi.mock('@/services/auth/custom-oauth-config.service.js', () => ({
  CustomOAuthConfigService: { getInstance: () => ({}) },
}));
vi.mock('@/services/auth/oauth-pkce.service.js', () => ({
  OAuthPKCEService: { getInstance: () => ({ createCode: () => 'exchange-code' }) },
}));
vi.mock('@/services/logs/audit.service.js', () => ({
  AuditService: { getInstance: () => ({ log: vi.fn() }) },
}));
vi.mock('@/providers/oauth/custom.provider.js', () => ({
  CustomOAuthProvider: { getInstance: () => ({ handleCallback: mocks.handleCallback }) },
}));
vi.mock('@/utils/logger.js', () => ({
  default: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

import customOAuthRouter from '../../src/api/routes/auth/custom-oauth.routes.js';
import { AppError } from '../../src/utils/errors.js';

async function callback(): Promise<URL> {
  const state = jwt.sign(
    { provider: 'acme', redirectUri: 'https://app.example/cb', codeChallenge: 'challenge' },
    'test-secret'
  );
  const app = express().use('/custom', customOAuthRouter);
  const res = await request(app).get('/custom/acme/callback').query({ code: 'code', state });
  expect(res.status).toBe(302);
  return new URL(res.headers.location);
}

describe('GET /api/auth/oauth/custom/:key/callback', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('JWT_SECRET', 'test-secret');
    mocks.findOrCreateThirdPartyUser.mockResolvedValue({ user: { id: 'user-id' } });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([true, false])('passes the email verification state on (%s)', async (emailVerified) => {
    mocks.handleCallback.mockResolvedValue({
      provider: 'acme',
      providerId: '1',
      email: 'user@example.com',
      emailVerified,
      userName: 'User',
      avatarUrl: '',
      identityData: {},
    });

    const location = await callback();

    expect(location.searchParams.get('insforge_code')).toBe('exchange-code');
    expect(mocks.findOrCreateThirdPartyUser.mock.calls[0]?.[6]).toEqual({ emailVerified });
  });

  it('shows the user a client error but keeps internal errors generic', async () => {
    mocks.handleCallback.mockRejectedValueOnce(
      new AppError('An account with this email already exists', 409, 'AUTH_EMAIL_EXISTS')
    );
    expect((await callback()).searchParams.get('error')).toBe(
      'An account with this email already exists'
    );

    mocks.handleCallback.mockRejectedValueOnce(new Error('connect ECONNREFUSED 10.0.0.1'));
    expect((await callback()).searchParams.get('error')).toBe('Authentication failed');
  });
});
