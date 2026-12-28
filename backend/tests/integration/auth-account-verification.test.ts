/**
 * What happens to an unverified account when its email is proven for the first time, by a
 * verified OAuth identity or an email code. Runs the real routes and services against the
 * real schema.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import jwt from 'jsonwebtoken';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Pool as PgPool } from 'pg';
import type { AuthService as AuthServiceType } from '../../src/services/auth/auth.service.js';
import type { OAuthPKCEService as PKCEServiceType } from '../../src/services/auth/oauth-pkce.service.js';
import type { SocketManager as SocketManagerType } from '../../src/infra/socket/socket.manager.js';

const state = vi.hoisted(() => {
  process.env.JWT_SECRET = 'integration-secret-long-enough-for-hs256';
  process.env.ROOT_ADMIN_USERNAME = 'admin';
  process.env.ROOT_ADMIN_PASSWORD = 'admin-password';
  return { pool: undefined as unknown };
});

vi.mock('../../src/infra/database/database.manager.js', () => ({
  DatabaseManager: { getInstance: () => ({ getPool: () => state.pool }) },
}));
vi.mock('../../src/utils/logger.js', () => ({
  default: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));

import { getConnections } from './utils';

const PASSWORD = 'first-password';

let pool: PgPool;
let teardown: () => Promise<void>;
let server: Server;
let baseUrl: string;
let auth: AuthServiceType;
let pkce: PKCEServiceType;
let sockets: SocketManagerType;
let createSignInCode: (email: string) => Promise<string>;
let createResetToken: (email: string, delivery: 'link' | 'code') => Promise<string>;
let createVerifyToken: (email: string, delivery: 'link' | 'code') => Promise<string>;

let counter = 0;
const newEmail = () => `user${++counter}@example.com`;
let clientIp = 0;

interface Reply {
  status: number;
  body: {
    accessToken: string;
    refreshToken: string;
    user: { id: string; email: string; emailVerified: boolean; providers: string[] };
    [key: string]: unknown;
  };
}

async function call(method: string, path: string, body?: unknown, token?: string): Promise<Reply> {
  const separator = path.includes('?') ? '&' : '?';
  const response = await fetch(`${baseUrl}${path}${separator}client_type=mobile`, {
    method,
    headers: {
      'content-type': 'application/json',
      // Rate limits are per address and not what these tests are about
      'x-forwarded-for': `10.0.${(++clientIp >> 8) & 255}.${clientIp & 255}`,
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, body: (await response.json()) as Reply['body'] };
}

const login = (email: string, password = PASSWORD) =>
  call('POST', '/sessions', { email, password });
const refresh = (refreshToken: string) => call('POST', '/refresh', { refreshToken });
const currentUser = (token: string) => call('GET', '/sessions/current', undefined, token);

/** Registers with a password and returns the session that registration hands out. */
async function register(email: string) {
  await auth.register(email, PASSWORD);
  const session = await login(email);
  expect(session.status).toBe(200);
  return session.body;
}

const signInWithProvider = (
  provider: string,
  providerId: string,
  email: string,
  emailVerified = true
) =>
  auth.findOrCreateThirdPartyUser(
    provider,
    providerId,
    email,
    'Name',
    '',
    { sub: providerId, email },
    { emailVerified }
  );

const VERIFIER = 'a-code-verifier-that-is-long-enough-to-pass-validation';
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url');

/** The part of an OAuth callback after the provider answered: sign in, issue the code. */
async function callbackCode(...args: Parameters<typeof signInWithProvider>) {
  const session = await signInWithProvider(...args);
  return pkce.createCode({
    userId: session.user.id,
    sessionVersion: session.sessionVersion,
    provider: args[0],
    codeChallenge: CHALLENGE,
  });
}
const exchange = (code: string) =>
  call('POST', '/oauth/exchange', { code, code_verifier: VERIFIER });

/** Minimal Socket.IO client: resolves once the server accepted the token. */
async function connectSocket(token: string) {
  const ws = new WebSocket(`${baseUrl.replace('http', 'ws')}/socket.io/?EIO=4&transport=websocket`);
  const closed = new Promise<void>((resolve) => ws.addEventListener('close', () => resolve()));
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener('message', ({ data }) => {
      const packet = String(data);
      if (packet.startsWith('0')) {
        ws.send(`40${JSON.stringify({ token })}`);
      } else if (packet.startsWith('40')) {
        resolve();
      } else if (packet.startsWith('44')) {
        reject(new Error(packet));
      }
    });
  });
  return { closed, isOpen: () => ws.readyState === WebSocket.OPEN, close: () => ws.close() };
}

const signInWithEmailCode = async (email: string) =>
  call('POST', '/sessions', { method: 'otp', email, otp: await createSignInCode(email) });

const row = async (email: string) =>
  (await pool.query('SELECT * FROM auth.users WHERE email = $1', [email])).rows[0];
const providersOf = async (userId: string) =>
  (
    await pool.query(
      'SELECT provider FROM auth.user_providers WHERE user_id = $1 ORDER BY provider',
      [userId]
    )
  ).rows.map((r: { provider: string }) => r.provider);
const addProvider = (userId: string, provider: string, id: string) =>
  pool.query(
    `INSERT INTO auth.user_providers (user_id, provider, provider_account_id) VALUES ($1, $2, $3)`,
    [userId, provider, id]
  );

beforeAll(async () => {
  const connections = await getConnections();
  teardown = connections.teardown;
  const { Pool } = await import('pg');
  pool = new Pool({ ...connections.pg.config, max: 20 } as ConstructorParameters<typeof Pool>[0]);
  state.pool = pool;

  const { default: express } = await import('express');
  const { default: cookieParser } = await import('cookie-parser');
  const { default: router } = await import('../../src/api/routes/auth/index.routes.js');
  const { errorMiddleware } = await import('../../src/api/middlewares/error.js');
  const { AuthService } = await import('../../src/services/auth/auth.service.js');
  const { OAuthPKCEService } = await import('../../src/services/auth/oauth-pkce.service.js');
  const { AuthOTPService, OTPPurpose, OTPType } =
    await import('../../src/services/auth/auth-otp.service.js');
  const { SocketManager } = await import('../../src/infra/socket/socket.manager.js');
  auth = AuthService.getInstance();
  pkce = OAuthPKCEService.getInstance();
  sockets = SocketManager.getInstance();
  createSignInCode = async (email) =>
    (await AuthOTPService.getInstance().createEmailOTP(email, OTPPurpose.SIGN_IN)).otp;
  createResetToken = async (email, delivery) => {
    const otps = AuthOTPService.getInstance();
    if (delivery === 'link') {
      return (await otps.createEmailOTP(email, OTPPurpose.RESET_PASSWORD, OTPType.HASH_TOKEN)).otp;
    }
    const { otp } = await otps.createEmailOTP(email, OTPPurpose.RESET_PASSWORD);
    return (await otps.exchangeCodeForToken(email, OTPPurpose.RESET_PASSWORD, otp)).token;
  };
  createVerifyToken = async (email, delivery) =>
    (
      await AuthOTPService.getInstance().createEmailOTP(
        email,
        OTPPurpose.VERIFY_EMAIL,
        delivery === 'link' ? OTPType.HASH_TOKEN : OTPType.NUMERIC_CODE,
        { redirectTo: 'https://app.example.com/' }
      )
    ).otp;

  const app = express();
  app.set('trust proxy', true);
  app.use(express.json(), cookieParser());
  app.use('/', router);
  app.use(errorMiddleware);
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  sockets.initialize(server);
}, 60_000);

afterAll(async () => {
  pkce?.destroy();
  sockets?.close();
  await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)));
  await pool?.end();
  await teardown?.();
});

const PROOFS: Array<[string, (email: string) => Promise<Reply>]> = [
  [
    'verified OAuth sign-in',
    async (email) => exchange(await callbackCode('google', `g-${email}`, email)),
  ],
  ['email code sign-in', signInWithEmailCode],
];

describe.each(PROOFS)('first proof of an unverified email: %s', (_name, prove) => {
  it('removes the password', async () => {
    const email = newEmail();
    await register(email);

    const owner = await prove(email);

    expect(owner.body.user).toMatchObject({ email, emailVerified: true });
    expect((await login(email)).status).toBe(401);
    expect((await row(email)).password).toBeNull();
  });

  it('ends sessions issued earlier and keeps the new one', async () => {
    const email = newEmail();
    const earlier = await register(email);

    const owner = await prove(email);

    expect((await refresh(earlier.refreshToken)).status).toBe(401);
    const renewed = await refresh(owner.body.refreshToken);
    expect(renewed.status).toBe(200);
    expect((await refresh(renewed.body.refreshToken)).status).toBe(200);
  });

  it('removes provider links made earlier', async () => {
    const email = newEmail();
    const { user } = await register(email);
    await addProvider(user.id, 'microsoft', `m-${email}`);

    await prove(email);

    expect(await providersOf(user.id)).not.toContain('microsoft');
    await expect(signInWithProvider('microsoft', `m-${email}`, email, false)).rejects.toMatchObject(
      { statusCode: 409 }
    );
  });

  it('voids an OAuth code issued earlier but not exchanged yet', async () => {
    const email = newEmail();
    const { user } = await register(email);
    await addProvider(user.id, 'microsoft', `m-${email}`);
    const code = await callbackCode('microsoft', `m-${email}`, email, false);

    await prove(email);

    expect((await exchange(code)).status).toBe(400);
  });

  it('closes realtime connections opened earlier and refuses the old access token', async () => {
    const email = newEmail();
    const earlier = await register(email);
    const socket = await connectSocket(earlier.accessToken);
    expect(socket.isOpen()).toBe(true);

    const owner = await prove(email);
    await socket.closed;

    await (
      await connectSocket(earlier.accessToken)
    ).closed;

    const fresh = await connectSocket(owner.body.accessToken);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(fresh.isOpen()).toBe(true);
    fresh.close();
  });

  it('leaves no session behind when password sign-ins and refreshes run at the same time', async () => {
    const accounts = await Promise.all(
      Array.from({ length: 12 }, async () => {
        const email = newEmail();
        return { email, session: await register(email) };
      })
    );

    await Promise.all(
      accounts.map(async ({ email, session }, i) => {
        const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
        const racers = Promise.all([
          login(email),
          refresh(session.refreshToken),
          pause(i * 5).then(() => login(email)),
          pause(i * 5).then(() => refresh(session.refreshToken)),
        ]);
        const [, owner] = await Promise.all([racers, pause(i * 8).then(() => prove(email))]);

        for (const racer of await racers) {
          if (racer.status === 200) {
            expect((await refresh(racer.body.refreshToken)).status).toBe(401);
          }
        }
        expect((await refresh(owner.body.refreshToken)).status).toBe(200);
      })
    );
  });

  it('changes nothing on an account that was already verified', async () => {
    const email = newEmail();
    const earlier = await register(email);
    await addProvider(earlier.user.id, 'github', `h-${email}`);
    await pool.query('UPDATE auth.users SET email_verified = true WHERE email = $1', [email]);

    const owner = await prove(email);

    expect(owner.body.user.id).toBe(earlier.user.id);
    expect((await login(email)).status).toBe(200);
    expect((await refresh(earlier.refreshToken)).status).toBe(200);
    expect(await providersOf(earlier.user.id)).toContain('github');
  });
});

describe('verified OAuth sign-in', () => {
  it('two providers proving the email at once both stay linked', async () => {
    const email = newEmail();
    const { user } = await register(email);

    await Promise.all([
      signInWithProvider('google', `g-${email}`, email),
      signInWithProvider('github', `h-${email}`, email),
    ]);

    expect(await providersOf(user.id)).toEqual(['github', 'google']);
  });

  it('the same identity arriving twice at once signs in twice', async () => {
    const email = newEmail();
    const { user } = await register(email);

    const sessions = await Promise.all([
      signInWithProvider('google', `g-${email}`, email),
      signInWithProvider('google', `g-${email}`, email),
    ]);

    expect(sessions.map((s) => s.user.id)).toEqual([user.id, user.id]);
    expect(await providersOf(user.id)).toEqual(['google']);
  });

  it('a removed identity signing in at the same moment gets no lasting session', async () => {
    await Promise.all(
      Array.from({ length: 20 }, async () => {
        const email = newEmail();
        const userId = (await auth.register(email, PASSWORD)).user?.id as string;
        await addProvider(userId, 'microsoft', `m-${email}`);

        const [earlier] = await Promise.allSettled([
          callbackCode('microsoft', `m-${email}`, email, false),
          signInWithProvider('google', `g-${email}`, email),
        ]);

        if (earlier.status === 'fulfilled') {
          expect((await exchange(earlier.value)).status).toBe(400);
        }
      })
    );
  });

  it('an identity already linked to an unverified account keeps its link when it proves the email', async () => {
    const email = newEmail();
    const earlier = await register(email);
    await addProvider(earlier.user.id, 'google', `g-${email}`);
    await addProvider(earlier.user.id, 'microsoft', `m-${email}`);

    const owner = await exchange(await callbackCode('google', `g-${email}`, email));

    expect(owner.body.user).toMatchObject({ id: earlier.user.id, emailVerified: true });
    expect(await providersOf(earlier.user.id)).toEqual(['google']);
    expect((await login(email)).status).toBe(401);
    expect((await refresh(earlier.refreshToken)).status).toBe(401);
  });
});

const NEW_PASSWORD = 'second-password';
const resetPassword = async (email: string, delivery: 'link' | 'code') =>
  call('POST', '/email/reset-password', {
    newPassword: NEW_PASSWORD,
    otp: await createResetToken(email, delivery),
  });

describe.each(['link', 'code'] as const)('password reset by emailed %s', (delivery) => {
  it('on an unverified account keeps only the new password', async () => {
    const email = newEmail();
    const earlier = await register(email);
    await addProvider(earlier.user.id, 'microsoft', `m-${email}`);
    const pendingCode = await callbackCode('microsoft', `m-${email}`, email, false);
    const socket = await connectSocket(earlier.accessToken);

    expect((await resetPassword(email, delivery)).status).toBe(200);

    expect({
      earlierRefresh: (await refresh(earlier.refreshToken)).status,
      pendingCode: (await exchange(pendingCode)).status,
      providers: await providersOf(earlier.user.id),
      oldPassword: (await login(email)).status,
    }).toEqual({ earlierRefresh: 401, pendingCode: 400, providers: [], oldPassword: 401 });
    await socket.closed;
    const owner = await login(email, NEW_PASSWORD);
    expect(owner.body.user).toMatchObject({ id: earlier.user.id, emailVerified: true });
    expect((await refresh(owner.body.refreshToken)).status).toBe(200);
  });

  it('on a verified account keeps provider links and ends earlier sessions', async () => {
    const email = newEmail();
    const earlier = await register(email);
    await addProvider(earlier.user.id, 'github', `h-${email}`);
    await pool.query('UPDATE auth.users SET email_verified = true WHERE email = $1', [email]);
    const socket = await connectSocket(earlier.accessToken);

    expect((await resetPassword(email, delivery)).status).toBe(200);

    expect(await providersOf(earlier.user.id)).toEqual(['github']);
    expect((await refresh(earlier.refreshToken)).status).toBe(401);
    await socket.closed;
    expect((await login(email, NEW_PASSWORD)).status).toBe(200);
  });
});

/** Sets whether the project requires verified emails; without a row it does not. */
async function requireVerification(required: boolean) {
  await pool.query('DELETE FROM auth.config');
  await pool.query('INSERT INTO auth.config (require_email_verification) VALUES ($1)', [required]);
}

describe('new identity whose provider did not verify the email', () => {
  afterEach(() => requireVerification(false));

  it('signs in at once with the claimed address, unverified and in the form sign-up uses', async () => {
    const email = newEmail();

    const { user } = await signInWithProvider(
      'microsoft',
      `m-${email}`,
      email.toUpperCase(),
      false
    );

    expect(user).toMatchObject({ email, emailVerified: false });
  });

  it('gives no hold on the address: its owner takes the account over', async () => {
    const email = newEmail();
    const earlier = (await exchange(await callbackCode('microsoft', `m-${email}`, email, false)))
      .body;

    const owner = await signInWithProvider('google', `g-${email}`, email);

    expect(owner.user).toMatchObject({ id: earlier.user.id, emailVerified: true });
    expect(await providersOf(earlier.user.id)).toEqual(['google']);
    expect((await refresh(earlier.refreshToken)).status).toBe(401);
  });

  it.each(['', 'not-an-email', 'bob@users.noreply.x.local', 'a@users.noreply.oauth.local'])(
    'gets a generated address instead of the unusable claim %j',
    async (claimed) => {
      const { user } = await signInWithProvider('facebook', `f-${++counter}`, claimed, false);

      expect(user).toMatchObject({
        email: `${user.id}@users.noreply.oauth.local`,
        emailVerified: false,
      });
    }
  );

  it.each([true, false])(
    'is refused if an account has the address (that account verified: %s)',
    async (verified) => {
      const email = newEmail();
      const { user } = await register(email);
      await pool.query('UPDATE auth.users SET email_verified = $2 WHERE id = $1', [
        user.id,
        verified,
      ]);
      const before = await row(email);

      await expect(
        signInWithProvider('microsoft', `m-${email}`, email, false)
      ).rejects.toMatchObject({
        statusCode: 409,
        message: expect.stringContaining('Sign in with your existing method'),
      });

      expect(await row(email)).toEqual(before);
      expect(await providersOf(user.id)).toEqual([]);
    }
  );

  it('is refused if the project requires verified emails', async () => {
    await requireVerification(true);
    const email = newEmail();

    await expect(signInWithProvider('microsoft', `m-${email}`, email, false)).rejects.toMatchObject(
      { statusCode: 403 }
    );

    expect(await row(email)).toBeUndefined();
  });

  it('keeps signing in after the project starts to require verified emails', async () => {
    const email = newEmail();
    const { user } = await signInWithProvider('microsoft', `m-${email}`, email, false);
    await requireVerification(true);

    const again = await signInWithProvider('microsoft', `m-${email}`, email, false);

    expect(again.user).toMatchObject({ id: user.id, emailVerified: false });
  });
});

// Lowercasing in Unicode turns the Kelvin sign and the dotted capital I into plain k and i
describe.each([
  ['\u212Aim', 'kim'],
  ['m\u0130ke', 'mike'],
])('addresses that only look alike after lowercasing: %s and %s', (other, ascii) => {
  it.each(PROOFS)('stay separate accounts: %s', async (_name, prove) => {
    const domain = `d${++counter}.example.com`;
    const { user } = await signInWithProvider('google', `o-${domain}`, `${other}@${domain}`);

    const owner = await prove(`${ascii}@${domain}`);

    expect(owner.body.user.id).not.toBe(user.id);
    expect(owner.body.user.email).toBe(`${ascii}@${domain}`);
  });

  it('stay separate when the plain address was there first', async () => {
    const domain = `d${++counter}.example.com`;
    const { user } = await signInWithProvider('google', `a-${domain}`, `${ascii}@${domain}`);

    const second = await signInWithProvider('google', `o-${domain}`, `${other}@${domain}`);

    expect(second.user.id).not.toBe(user.id);
  });

  it('do not verify an account that is already linked to the identity', async () => {
    const email = `${ascii}@d${++counter}.example.com`;
    const { user } = await register(email);
    await addProvider(user.id, 'google', `g-${email}`);

    const { user: after } = await signInWithProvider(
      'google',
      `g-${email}`,
      email.replace(ascii, other)
    );

    expect(after).toMatchObject({ id: user.id, emailVerified: false });
  });
});

it('email case is still ignored, and identical non-ASCII addresses still match', async () => {
  const domain = `d${++counter}.example.com`;
  for (const [first, second] of [
    ['Bob', 'bOB'],
    ['m\u0130ke', 'm\u0130ke'],
  ]) {
    const { user } = await signInWithProvider('google', `1-${first}`, `${first}@${domain}`);
    const again = await signInWithProvider('github', `2-${first}`, `${second}@${domain}`);
    expect(again.user.id).toBe(user.id);
  }
});

describe('session tokens', () => {
  it('a refresh token is not accepted as an access token', async () => {
    const session = await register(newEmail());

    expect((await currentUser(session.accessToken)).status).toBe(200);
    expect((await currentUser(session.refreshToken)).status).toBe(401);
  });

  it('refresh tokens issued before the upgrade keep working', async () => {
    const { user } = await register(newEmail());
    const legacy = jwt.sign(
      { sub: user.id, type: 'refresh', iss: 'insforge', csrfNonce: 'nonce', sessionType: 'user' },
      process.env.JWT_SECRET as string,
      { expiresIn: '7d' }
    );

    expect((await refresh(legacy)).status).toBe(200);
  });
});

describe('realtime connections with tokens that carry no session version', () => {
  const token = (sub: string) =>
    jwt.sign({ sub, email: 'a@example.com', role: 'authenticated' }, process.env.JWT_SECRET!, {
      expiresIn: '15m',
    });
  const staysOpen = async (sub: string) => {
    const socket = await connectSocket(token(sub));
    const open = await Promise.race([
      socket.closed.then(() => false),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 300)),
    ]);
    socket.close();
    return open;
  };

  it('are closed if the token is from before the upgrade and its session has ended', async () => {
    const email = newEmail();
    const { user } = await register(email);
    expect(await staysOpen(user.id)).toBe(true);

    await resetPassword(email, 'code');

    expect(await staysOpen(user.id)).toBe(false);
  });

  it('stay open for third-party tokens', async () => {
    expect(await staysOpen('user_2abc')).toBe(true);
    expect(await staysOpen(randomUUID())).toBe(true);
  });

  it('stay open once every token from before the upgrade has expired', async () => {
    const email = newEmail();
    const { user } = await register(email);
    await resetPassword(email, 'code');
    const uptime = vi.spyOn(process, 'uptime').mockReturnValue(16 * 60);
    try {
      expect(await staysOpen(user.id)).toBe(true);
    } finally {
      uptime.mockRestore();
    }
  });
});

/** The ordinary verification email. Returns the new session, which only the code gives. */
async function verifyEmail(email: string, delivery: 'link' | 'code') {
  const token = await createVerifyToken(email, delivery);
  if (delivery === 'code') {
    return call('POST', '/email/verify', { email, otp: token });
  }
  const response = await fetch(`${baseUrl}/email/verify-link?token=${token}`, {
    redirect: 'manual',
    headers: { 'x-forwarded-for': `10.9.0.${++clientIp & 255}` },
  });
  expect(response.headers.get('location')).toContain('insforge_status=success');
}

describe.each(['link', 'code'] as const)('verification email with a %s', (delivery) => {
  it('removes provider links that never proved the address, and their sessions', async () => {
    const email = newEmail();
    const earlier = (await exchange(await callbackCode('microsoft', `m-${email}`, email, false)))
      .body;
    const pendingCode = await callbackCode('microsoft', `m-${email}`, email, false);
    const socket = await connectSocket(earlier.accessToken);

    const owner = await verifyEmail(email, delivery);

    expect(await providersOf(earlier.user.id)).toEqual([]);
    expect((await refresh(earlier.refreshToken)).status).toBe(401);
    expect((await exchange(pendingCode)).status).toBe(400);
    await socket.closed;
    await expect(signInWithProvider('microsoft', `m-${email}`, email, false)).rejects.toMatchObject(
      { statusCode: 409 }
    );
    expect(await row(email)).toMatchObject({ id: earlier.user.id, email_verified: true });
    if (owner) {
      expect((await refresh(owner.body.refreshToken)).status).toBe(200);
    }
  });

  it('keeps the password and sessions of a user who signed up with a password', async () => {
    const email = newEmail();
    const earlier = await register(email);

    await verifyEmail(email, delivery);

    expect((await row(email)).email_verified).toBe(true);
    expect((await login(email)).status).toBe(200);
    expect((await refresh(earlier.refreshToken)).status).toBe(200);
  });

  it('changes nothing on an account that was already verified', async () => {
    const email = newEmail();
    const earlier = await register(email);
    await addProvider(earlier.user.id, 'github', `h-${email}`);
    await pool.query('UPDATE auth.users SET email_verified = true WHERE email = $1', [email]);

    await verifyEmail(email, delivery);

    expect(await providersOf(earlier.user.id)).toEqual(['github']);
    expect((await refresh(earlier.refreshToken)).status).toBe(200);
  });
});
