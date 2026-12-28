import jwt from 'jsonwebtoken';
import { describe, expect, it, vi } from 'vitest';

const SECRET = vi.hoisted(
  () => (process.env.JWT_SECRET = 'test-secret-long-enough-for-signing-32chars')
);

import { TokenManager } from '../../src/infra/security/token.manager';

const tokenManager = TokenManager.getInstance();
const user = { sub: 'user-1', email: 'user@example.com', role: 'authenticated' as const };

describe('TokenManager session version', () => {
  it('carries the version in refresh and access tokens', () => {
    const { refreshToken } = tokenManager.generateRefreshTokenWithCsrf('user-1', 'user', 'n', 4);
    expect(tokenManager.verifyRefreshToken(refreshToken)).toMatchObject({
      csrfNonce: 'n',
      sessionVersion: 4,
    });

    const accessToken = tokenManager.generateAccessToken({ ...user, sessionVersion: 4 });
    expect(tokenManager.verifyToken(accessToken)).toEqual({ ...user, sessionVersion: 4 });
  });

  it.each(['user', 'admin'] as const)(
    'does not accept a %s refresh token as an access token',
    (type) => {
      const refreshToken = tokenManager.generateRefreshToken('user-1', type);
      expect(() => tokenManager.verifyToken(refreshToken)).toThrow(
        expect.objectContaining({ statusCode: 401 })
      );
    }
  );

  it('accepts a third-party token signed with the shared secret, without a version', () => {
    const token = jwt.sign(user, SECRET, { algorithm: 'HS256', expiresIn: '5m' });
    expect(tokenManager.verifyToken(token)).toEqual(user);
  });
});
