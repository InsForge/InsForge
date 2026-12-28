/**
 * Only an email the provider explicitly asserts as verified may select an existing
 * account or mark one as verified. These run the real providers and the real AuthService;
 * only the provider HTTP responses and PostgreSQL are replaced.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CryptoKey, JWK } from 'jose';

interface UserRow {
  id: string;
  email: string;
  password: string | null;
  email_verified: boolean;
  session_version?: number;
}
interface LinkRow {
  user_id: string;
  provider: string;
  provider_account_id: string;
}

const mocks = vi.hoisted(() => ({
  axiosGet: vi.fn(),
  axiosPost: vi.fn(),
  isAxiosError: (error: unknown) => error instanceof Error && 'isAxiosError' in error,
  getAuthConfig: vi.fn(),
  verifyGoogleToken: vi.fn(),
  pool: { query: vi.fn(), connect: vi.fn() },
  jwks: { keys: [] as unknown[], error: undefined as Error | undefined },
}));

vi.mock('axios', () => ({
  default: { get: mocks.axiosGet, post: mocks.axiosPost, isAxiosError: mocks.isAxiosError },
}));

vi.mock('google-auth-library', () => ({
  OAuth2Client: class {
    verifyIdToken = mocks.verifyGoogleToken;
  },
}));

// Real signature checks, against a local key set instead of the providers' endpoints
vi.mock('jose', async (importOriginal) => {
  const jose = await importOriginal<typeof import('jose')>();
  return {
    ...jose,
    createRemoteJWKSet:
      () =>
      async (...args: Parameters<ReturnType<typeof jose.createLocalJWKSet>>) => {
        if (mocks.jwks.error) {
          throw mocks.jwks.error;
        }
        return jose.createLocalJWKSet({ keys: mocks.jwks.keys as JWK[] })(...args);
      },
  };
});

vi.mock('../../src/infra/database/database.manager.js', () => ({
  DatabaseManager: { getInstance: () => ({ getPool: () => mocks.pool }) },
}));
vi.mock('../../src/utils/logger.js', () => ({
  default: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}));
vi.mock('../../src/utils/environment.js', () => ({
  getApiBaseUrl: () => 'http://localhost:7130',
}));
vi.mock('../../src/services/auth/auth-config.service.js', () => ({
  AuthConfigService: { getInstance: () => ({ getAuthConfig: mocks.getAuthConfig }) },
}));
vi.mock('../../src/services/auth/oauth-config.service.js', () => ({
  OAuthConfigService: {
    getInstance: () => ({
      getConfigByProvider: async () => ({ clientId: 'client-id' }),
      getClientSecretByProvider: async () => 'client-secret',
    }),
  },
}));
vi.mock('../../src/services/auth/custom-oauth-config.service.js', () => ({
  CustomOAuthConfigService: {
    getInstance: () => ({
      getConfigByKey: async () => ({
        clientId: 'client-id',
        discoveryEndpoint: 'https://idp.example/.well-known/openid-configuration',
      }),
      getClientSecretByKey: async () => 'client-secret',
    }),
  },
}));
vi.mock('../../src/infra/security/token.manager.js', () => ({
  TokenManager: {
    getInstance: () => ({
      generateAccessToken: ({ sub, email }: { sub: string; email: string }) => `${sub}|${email}`,
    }),
  },
}));
vi.mock('../../src/infra/config/app.config.js', () => ({
  appConfig: {
    auth: { rootAdminUsername: 'admin', rootAdminPassword: 'admin-password' },
    app: { jwtSecret: 'test-secret' },
    cloud: { projectId: null },
  },
}));

import { errors } from 'jose';
import { AuthService } from '../../src/services/auth/auth.service.js';
import { CustomOAuthProvider } from '../../src/providers/oauth/custom.provider.js';
import { isVerifiedClaim } from '../../src/providers/oauth/email-verification.js';

const EXISTING_ID = '11111111-1111-4111-8111-111111111111';
const EXISTING_EMAIL = 'Owner@Example.com';
const EMAIL = 'owner@example.com';
const SUBJECT = '4242';

let users: UserRow[];
let links: LinkRow[];
let service: AuthService;
let signingKey: CryptoKey;

/** Answers the statements AuthService issues, with the real unique constraints. */
async function runSql(sql: string, params: unknown[] = []): Promise<{ rows: unknown[] }> {
  const text = sql.replace(/\s+/g, ' ').trim();
  const uniqueViolation = () => Object.assign(new Error('duplicate key'), { code: '23505' });

  if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(text)) {
    return { rows: [] };
  }
  if (text.startsWith('SELECT p.user_id, u.email')) {
    return {
      rows: links
        .filter((l) => l.provider === params[0] && l.provider_account_id === params[1])
        .map((l) => ({
          session_version: 0,
          ...users.find((u) => u.id === l.user_id),
          user_id: l.user_id,
        })),
    };
  }
  if (text.startsWith('SELECT email_verified FROM auth.users') && text.endsWith('FOR UPDATE')) {
    const email = String(params[1]).toLowerCase();
    return { rows: users.filter((u) => u.id === params[0] && u.email.toLowerCase() === email) };
  }
  if (text.startsWith('DELETE FROM auth.user_providers')) {
    const [userId, provider, accountId] = params;
    links = links.filter(
      (l) =>
        l.user_id !== userId || (l.provider === provider && l.provider_account_id === accountId)
    );
    return { rows: [] };
  }
  if (text.startsWith('UPDATE auth.user_providers')) {
    return { rows: [] };
  }
  if (text.startsWith('SELECT * FROM auth.users WHERE lower(email)')) {
    const email = String(params[0]).toLowerCase();
    return { rows: users.filter((u) => u.email.toLowerCase() === email).slice(0, 1) };
  }
  if (text.startsWith('INSERT INTO auth.user_providers')) {
    const [user_id, provider, provider_account_id] = params as string[];
    const existing = links.find(
      (l) => l.provider === provider && l.provider_account_id === provider_account_id
    );
    if (existing && text.includes('ON CONFLICT')) {
      return { rows: existing.user_id === user_id ? [{ user_id }] : [] };
    }
    if (existing) {
      throw uniqueViolation();
    }
    links.push({ user_id, provider, provider_account_id });
    return { rows: [{ user_id }] };
  }
  if (text.startsWith('INSERT INTO auth.users')) {
    const [id, email, , verified] = params as [string, string, string, boolean | undefined];
    if (users.some((u) => u.email === email)) {
      throw uniqueViolation();
    }
    users.push({ id, email, password: null, email_verified: verified ?? true });
    return { rows: [] };
  }
  if (text.startsWith('UPDATE auth.users SET password = NULL, email_verified = true')) {
    const user = users.find((u) => u.id === params[0]);
    if (user) {
      user.password = null;
      user.email_verified = true;
      user.session_version = (user.session_version ?? 0) + 1;
    }
    return { rows: [] };
  }
  if (text.includes('FROM auth.users u') && text.includes('WHERE u.id = $1')) {
    return {
      rows: users
        .filter((u) => u.id === params[0])
        .map((u) => ({
          session_version: 0,
          ...u,
          providers: links
            .filter((l) => l.user_id === u.id)
            .map((l) => l.provider)
            .join(','),
        })),
    };
  }
  throw new Error(`Unexpected SQL: ${text}`);
}

async function signIdToken(issuer: string, claims: Record<string, unknown>): Promise<string> {
  const { SignJWT } = await import('jose');
  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
    .setIssuer(issuer)
    .setAudience('client-id')
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(signingKey);
}

/** Route provider GETs by URL; an Error value rejects. */
function answerGet(responses: Record<string, unknown>): void {
  mocks.axiosGet.mockImplementation(async (url: string) => {
    if (!(url in responses)) {
      throw new Error(`Unexpected GET ${url}`);
    }
    if (responses[url] instanceof Error) {
      throw responses[url];
    }
    return { data: responses[url] };
  });
}

const claim = (name: string, value: unknown) => (value === undefined ? {} : { [name]: value });

type SignIn = (email: string | undefined, verified: unknown) => Promise<unknown>;
let callbackCode = 0;
const nextCode = () => `code-${++callbackCode}`;

const mockGoogleClaims = (email: string | undefined, verified: unknown) =>
  mocks.verifyGoogleToken.mockResolvedValue({
    getPayload: () => ({
      sub: SUBJECT,
      ...claim('email', email),
      ...claim('email_verified', verified),
    }),
  });

const google: SignIn = (email, verified) => {
  mocks.axiosPost.mockResolvedValue({ data: { access_token: 'at', id_token: 'it' } });
  mockGoogleClaims(email, verified);
  return service.handleOAuthCallback('google', { code: nextCode() });
};

const linkedin: SignIn = async (email, verified) => {
  const id_token = await signIdToken('https://www.linkedin.com/oauth', {
    sub: SUBJECT,
    ...claim('email', email),
    ...claim('email_verified', verified),
  });
  mocks.axiosPost.mockResolvedValue({ data: { access_token: 'at', id_token } });
  return service.handleOAuthCallback('linkedin', { code: nextCode() });
};

const apple: SignIn = async (email, verified) =>
  service.handleOAuthCallback('apple', {
    token: await signIdToken('https://appleid.apple.com', {
      sub: SUBJECT,
      ...claim('email', email),
      ...claim('email_verified', verified),
    }),
  });

const github: SignIn = (email, verified) => {
  mocks.axiosPost.mockResolvedValue({ data: { access_token: 'at' } });
  answerGet({
    'https://api.github.com/user': { id: Number(SUBJECT), login: 'octo', email: null },
    'https://api.github.com/user/emails': email
      ? [{ email, primary: true, ...claim('verified', verified) }]
      : [],
  });
  return service.handleOAuthCallback('github', { code: nextCode() });
};

const discord: SignIn = (email, verified) => {
  mocks.axiosPost.mockResolvedValue({ data: { access_token: 'at' } });
  answerGet({
    'https://discord.com/api/users/@me': {
      id: SUBJECT,
      username: 'wump',
      ...claim('email', email),
      ...claim('verified', verified),
    },
  });
  return service.handleOAuthCallback('discord', { code: nextCode() });
};

const TENANT = 'aaaaaaaa-0000-4000-8000-000000000000';
const microsoftWith = async (
  graph: Record<string, unknown>,
  idTokenClaims: Record<string, unknown>,
  issuer = `https://login.microsoftonline.com/${TENANT}/v2.0`
) => {
  const id_token = await signIdToken(issuer, { sub: 's', tid: TENANT, ...idTokenClaims });
  mocks.axiosPost.mockResolvedValue({ data: { access_token: 'at', id_token } });
  answerGet({ 'https://graph.microsoft.com/v1.0/me': { id: SUBJECT, ...graph } });
  return service.handleOAuthCallback('microsoft', { code: nextCode() });
};
const microsoftEdov: SignIn = (email, edov) =>
  microsoftWith(
    { ...claim('mail', email) },
    { ...claim('email', email), ...claim('xms_edov', edov) }
  );
// Microsoft's string form of true is "1"
const microsoft: SignIn = (email, verified) =>
  microsoftEdov(email, verified === 'true' ? '1' : verified);

const facebook: SignIn = (email) => {
  answerGet({
    'https://graph.facebook.com/v21.0/oauth/access_token': { access_token: 'at' },
    // `verified` is about the account, not the address, so it must not count
    'https://graph.facebook.com/v21.0/me': {
      id: SUBJECT,
      name: 'Face',
      verified: true,
      ...claim('email', email),
    },
  });
  return service.handleOAuthCallback('facebook', { code: nextCode() });
};

const custom: SignIn = async (email, verified) => {
  const provider = CustomOAuthProvider.getInstance();
  answerGet({
    'https://idp.example/.well-known/openid-configuration': {
      authorization_endpoint: 'https://idp.example/authorize',
      token_endpoint: 'https://idp.example/token',
      userinfo_endpoint: 'https://idp.example/userinfo',
    },
    'https://idp.example/userinfo': {
      sub: SUBJECT,
      ...claim('email', email),
      ...claim('email_verified', verified),
    },
  });
  mocks.axiosPost.mockResolvedValue({ data: { access_token: 'at' } });
  await provider.generateOAuthUrl('acme', 'state');
  const user = await provider.handleCallback('acme', 'code', 'state');
  return service.findOrCreateThirdPartyUser(
    user.provider,
    user.providerId,
    user.email,
    user.userName,
    user.avatarUrl,
    user.identityData,
    { emailVerified: user.emailVerified }
  );
};

const googleIdToken: SignIn = (email, verified) => {
  mockGoogleClaims(email, verified);
  return service.signInWithIdToken('google', 'id-token');
};

const appleIdToken: SignIn = async (email, verified) => {
  const { createHash } = await import('node:crypto');
  const token = await signIdToken('https://appleid.apple.com', {
    sub: SUBJECT,
    nonce: createHash('sha256').update('nonce').digest('hex'),
    ...claim('email', email),
    ...claim('email_verified', verified),
  });
  return service.signInWithIdToken('apple', token, { nonce: 'nonce' });
};

const SHARED_PROVIDERS = [
  'google',
  'github',
  'discord',
  'linkedin',
  'facebook',
  'apple',
  'microsoft',
] as const;
const shared =
  (provider: (typeof SHARED_PROVIDERS)[number]): SignIn =>
  (email, verified) =>
    service.handleSharedCallback(provider, {
      provider,
      providerId: SUBJECT,
      name: 'Shared User',
      ...claim('email', email),
      ...claim('emailVerified', verified),
    });

const FLOWS: Array<{ name: string; provider: string; signIn: SignIn }> = [
  { name: 'google', provider: 'google', signIn: google },
  { name: 'linkedin', provider: 'linkedin', signIn: linkedin },
  { name: 'apple', provider: 'apple', signIn: apple },
  { name: 'github', provider: 'github', signIn: github },
  { name: 'discord', provider: 'discord', signIn: discord },
  { name: 'microsoft', provider: 'microsoft', signIn: microsoft },
  { name: 'facebook', provider: 'facebook', signIn: facebook },
  { name: 'custom OAuth', provider: 'acme', signIn: custom },
  { name: 'google ID token', provider: 'google', signIn: googleIdToken },
  { name: 'apple ID token', provider: 'apple', signIn: appleIdToken },
  ...SHARED_PROVIDERS.map((provider) => ({
    name: `shared ${provider}`,
    provider,
    signIn: shared(provider),
  })),
];

/** Flows that refuse a missing email outright instead of creating a separate account. */
const REJECTS_MISSING_EMAIL: Record<string, string> = {
  'custom OAuth': 'profile must include a user identifier (sub/id) and email',
  'google ID token': 'missing email claim',
  'apple ID token': 'A verified email address is required',
  'shared microsoft': 'missing required email',
};

const existingUser = () => users.find((u) => u.id === EXISTING_ID) as UserRow;

beforeAll(async () => {
  const { exportJWK, generateKeyPair } = await import('jose');
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  signingKey = privateKey;
  mocks.jwks.keys = [{ ...(await exportJWK(publicKey)), kid: 'test-key', alg: 'RS256' }];
});

beforeEach(() => {
  vi.clearAllMocks();
  users = [{ id: EXISTING_ID, email: EXISTING_EMAIL, password: 'hash', email_verified: false }];
  links = [];
  mocks.jwks.error = undefined;
  mocks.pool.query.mockImplementation(runSql);
  mocks.pool.connect.mockResolvedValue({ query: runSql, release: vi.fn() });
  mocks.getAuthConfig.mockResolvedValue({ disableSignup: false, requireEmailVerification: false });
  (AuthService as unknown as { instance?: AuthService }).instance = undefined;
  service = AuthService.getInstance();
});

describe('isVerifiedClaim', () => {
  it.each([true, 'true'])('accepts %j', (value) => {
    expect(isVerifiedClaim(value)).toBe(true);
  });

  it.each([false, 'false', undefined, null, '', 'yes', 'TRUE', 1, {}, [true]])(
    'rejects %j',
    (value) => {
      expect(isVerifiedClaim(value)).toBe(false);
    }
  );
});

describe.each(FLOWS)('$name sign-in', ({ name, provider, signIn }) => {
  // Facebook has no verification signal, so nothing makes its email verified
  it.skipIf(provider === 'facebook').each([true, 'true'])(
    'links a verified email to the existing account (claim %j)',
    async (verified) => {
      await expect(signIn(EMAIL, verified)).resolves.toMatchObject({
        user: { id: EXISTING_ID, emailVerified: true },
      });
      expect(links).toEqual([{ user_id: EXISTING_ID, provider, provider_account_id: SUBJECT }]);
      expect(existingUser()).toMatchObject({ password: null, session_version: 1 });
    }
  );

  it.each([undefined, false, 'false', null])(
    'does not link an unverified email (claim %j)',
    async (verified) => {
      const error = await signIn(EMAIL, verified).then(
        () => undefined,
        (e: unknown) => e
      );

      // Native Apple sign-in drops the unverified address and asks for a verified one
      expect(error).toMatchObject(
        name === 'apple ID token'
          ? { statusCode: 400, code: 'INVALID_INPUT' }
          : { statusCode: 409, code: 'AUTH_EMAIL_EXISTS' }
      );
      expect(links).toEqual([]);
      expect(existingUser().email_verified).toBe(false);
      expect(users).toHaveLength(1);
    }
  );

  it.each([undefined, false])(
    'keeps signing in an already-linked user (claim %j)',
    async (verified) => {
      links = [{ user_id: EXISTING_ID, provider, provider_account_id: SUBJECT }];

      await expect(signIn(EMAIL, verified)).resolves.toMatchObject({ user: { id: EXISTING_ID } });
      expect(existingUser().email_verified).toBe(false);
      expect(links).toHaveLength(1);
    }
  );

  it.each([undefined, true])(
    'never matches an account when the provider sends no email (claim %j)',
    async (verified) => {
      existingUser().email = '';

      const attempt = signIn(undefined, verified);
      const rejection = REJECTS_MISSING_EMAIL[name];
      if (rejection) {
        await expect(attempt).rejects.toThrow(rejection);
      } else {
        const { user } = (await attempt) as { user: { id: string; email: string } };
        expect(user.id).not.toBe(EXISTING_ID);
        expect(user.email).toBe(`${user.id}@users.noreply.oauth.local`);
      }

      expect(links.filter((l) => l.user_id === EXISTING_ID)).toEqual([]);
      expect(existingUser().email_verified).toBe(false);
    }
  );
});

describe('provider specifics', () => {
  it('GitHub: does not trust the profile email unless /user/emails lists it as verified', async () => {
    mocks.axiosPost.mockResolvedValue({ data: { access_token: 'at' } });
    answerGet({
      'https://api.github.com/user': { id: 1, login: 'octo', email: EMAIL },
      'https://api.github.com/user/emails': [
        { email: EMAIL, primary: true, verified: false },
        { email: 'mine@example.net', primary: false, verified: true },
      ],
    });

    const { user } = await service.handleOAuthCallback('github', { code: 'c' });

    expect(user.id).not.toBe(EXISTING_ID);
    expect(user).toMatchObject({ email: 'mine@example.net', emailVerified: true });
  });

  it('GitHub: a linked user still signs in when /user/emails is not readable', async () => {
    links = [{ user_id: EXISTING_ID, provider: 'github', provider_account_id: '1' }];
    mocks.axiosPost.mockResolvedValue({ data: { access_token: 'at' } });
    answerGet({
      'https://api.github.com/user': { id: 1, login: 'octo', email: EMAIL },
      'https://api.github.com/user/emails': new Error('403'),
    });

    await expect(service.handleOAuthCallback('github', { code: 'c' })).resolves.toMatchObject({
      user: { id: EXISTING_ID },
    });
  });

  it('Facebook: a shared payload that claims a verified email is not believed', async () => {
    await expect(shared('facebook')(EMAIL, true)).rejects.toMatchObject({ statusCode: 409 });
    expect(links).toEqual([]);
    expect(existingUser().email_verified).toBe(false);
  });

  it.each([1, 0, '0', 'true', 'yes'])('Microsoft: does not accept xms_edov %j', async (value) => {
    await expect(microsoftEdov(EMAIL, value)).rejects.toMatchObject({ statusCode: 409 });
  });

  it('Microsoft: a verified ID-token email does not vouch for a different Graph address', async () => {
    const result = await microsoftWith(
      { mail: EMAIL },
      { email: 'someone@tenant.example', xms_edov: true }
    );

    expect(result).toMatchObject({
      user: { email: 'someone@tenant.example', emailVerified: true },
    });
    expect(links.some((l) => l.user_id === EXISTING_ID)).toBe(false);
  });

  it('Microsoft: ignores xms_edov from an issuer that does not match the tenant', async () => {
    await expect(
      microsoftWith(
        { mail: EMAIL },
        { email: EMAIL, xms_edov: true },
        'https://login.microsoftonline.com/other/v2.0'
      )
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  it('X: creates an account under its placeholder address, even with verification required', async () => {
    mocks.getAuthConfig.mockResolvedValue({ disableSignup: false, requireEmailVerification: true });

    const { user } = await service.handleSharedCallback('x', { providerId: '7', username: 'jack' });
    expect(user).toMatchObject({ email: 'jack@users.noreply.x.local', emailVerified: false });

    await expect(
      service.handleSharedCallback('x', { providerId: '7', username: 'jack' })
    ).resolves.toMatchObject({ user: { id: user.id } });
  });

  it('X: a reused username gets its own account', async () => {
    const first = await service.handleSharedCallback('x', { providerId: '7', username: 'jack' });
    const second = await service.handleSharedCallback('x', { providerId: '8', username: 'jack' });

    expect(second.user.id).not.toBe(first.user.id);
    expect(second.user.email).toBe(`${second.user.id}@users.noreply.oauth.local`);
  });
});

describe('when the provider cannot be asked whether the email is verified', () => {
  const axiosError = (status?: number, message?: string) =>
    Object.assign(new Error(`status ${status}`), {
      isAxiosError: true,
      response: status ? { status, data: { message } } : undefined,
    });
  const githubEmailsAnswer = (emails: unknown, profileEmail: string | null = null) => {
    mocks.axiosPost.mockResolvedValue({ data: { access_token: 'at' } });
    answerGet({
      'https://api.github.com/user': { id: Number(SUBJECT), login: 'octo', email: profileEmail },
      'https://api.github.com/user/emails': emails,
    });
    return service.handleOAuthCallback('github', { code: nextCode() });
  };
  const microsoftKeysFail = (error: Error, claims: Record<string, unknown>) => {
    mocks.jwks.error = error;
    return microsoftWith({ mail: EMAIL }, { email: EMAIL, ...claims });
  };

  const githubFailures: Array<[string, unknown]> = [
    ['timeout', axiosError()],
    ['500', axiosError(500)],
    ['429', axiosError(429)],
    ['401', axiosError(401)],
    ['rate limit 403', axiosError(403, 'You have exceeded a secondary rate limit')],
    ['non-list body', { unexpected: true }],
  ];
  const keyFailures: Array<[string, () => Error]> = [
    ['timeout', () => new errors.JWKSTimeout()],
    ['non-200 response', () => new errors.JOSEError('Expected 200 OK')],
    ['malformed key set', () => new errors.JWKSInvalid()],
    ['network error', () => new TypeError('fetch failed')],
    ['unknown key', () => new errors.JWKSNoMatchingKey()],
  ];
  const failures: Array<[string, string, () => Promise<unknown>]> = [
    ...githubFailures.map(([name, answer]): [string, string, () => Promise<unknown>] => [
      `GitHub ${name}`,
      'github',
      () => githubEmailsAnswer(answer),
    ]),
    [
      'GitHub timeout with a profile email',
      'github',
      () => githubEmailsAnswer(axiosError(), EMAIL),
    ],
    ...keyFailures.map(([name, error]): [string, string, () => Promise<unknown>] => [
      `Microsoft keys ${name}`,
      'microsoft',
      () => microsoftKeysFail(error(), { xms_edov: true }),
    ]),
  ];

  it.each(failures)('%s: refuses a new identity and writes nothing', async (_name, _p, signIn) => {
    await expect(signIn()).rejects.toMatchObject({
      statusCode: 503,
      code: 'UPSTREAM_FAILURE',
      message: expect.stringContaining('try signing in again'),
    });
    expect(links).toEqual([]);
    expect(users).toHaveLength(1);
    expect(existingUser().email_verified).toBe(false);
  });

  it.each(failures)('%s: still signs in a linked user', async (_name, provider, signIn) => {
    links = [{ user_id: EXISTING_ID, provider, provider_account_id: SUBJECT }];

    await expect(signIn()).resolves.toMatchObject({ user: { id: EXISTING_ID } });
    expect(existingUser().email_verified).toBe(false);
  });

  it('GitHub: a retry after the failure reaches the existing account', async () => {
    await expect(githubEmailsAnswer(axiosError())).rejects.toMatchObject({ statusCode: 503 });
    await expect(github(EMAIL, true)).resolves.toMatchObject({ user: { id: EXISTING_ID } });
  });

  it.each([
    ['404', axiosError(404, 'Not Found')],
    ['403', axiosError(403, 'Resource not accessible by integration')],
  ])('GitHub: a missing email permission (%s) counts as unverified', async (_name, error) => {
    await expect(githubEmailsAnswer(error)).resolves.toMatchObject({
      user: { emailVerified: false },
    });
    expect(links.some((l) => l.user_id === EXISTING_ID)).toBe(false);
  });

  it('GitHub: finds a verified address on a later page', async () => {
    mocks.axiosPost.mockResolvedValue({ data: { access_token: 'at' } });
    const unverified = Array.from({ length: 100 }, (_, i) => ({
      email: `${i}@example.net`,
      primary: i === 0,
      verified: false,
    }));
    mocks.axiosGet.mockImplementation(
      async (url: string, config?: { params?: { page?: number } }) => {
        if (url === 'https://api.github.com/user') {
          return { data: { id: Number(SUBJECT), login: 'octo', email: null } };
        }
        return {
          data:
            config?.params?.page === 2
              ? [{ email: EMAIL, primary: false, verified: true }]
              : unverified,
        };
      }
    );

    await expect(
      service.handleOAuthCallback('github', { code: nextCode() })
    ).resolves.toMatchObject({ user: { id: EXISTING_ID } });
  });

  it('Microsoft: a token without xms_edov does not depend on the keys', async () => {
    await expect(microsoftKeysFail(new errors.JWKSTimeout(), {})).rejects.toMatchObject({
      statusCode: 409,
    });
  });

  it('Microsoft: a token whose signature is wrong counts as unverified', async () => {
    await expect(
      microsoftKeysFail(new errors.JWSSignatureVerificationFailed(), { xms_edov: true })
    ).rejects.toMatchObject({ statusCode: 409 });
  });
});

describe('new accounts without a verified email', () => {
  const NEW_EMAIL = 'new@example.com';

  it('are created unverified, without taking the claimed address', async () => {
    const { user, accessToken } = await service.handleSharedCallback('microsoft', {
      providerId: SUBJECT,
      email: NEW_EMAIL,
    });

    expect(user.emailVerified).toBe(false);
    expect(user.email).toBe(`${user.id}@users.noreply.oauth.local`);
    expect(accessToken).not.toContain(NEW_EMAIL);
    expect(users.some((u) => u.email === NEW_EMAIL)).toBe(false);
  });

  it('do not receive a later sign-in that proves the address', async () => {
    const first = await service.handleSharedCallback('microsoft', {
      providerId: SUBJECT,
      email: NEW_EMAIL,
    });
    const owner = await service.handleSharedCallback('google', {
      providerId: 'owner',
      email: NEW_EMAIL,
      emailVerified: true,
    });

    expect(owner.user).toMatchObject({ email: NEW_EMAIL, emailVerified: true });
    expect(owner.user.id).not.toBe(first.user.id);
  });

  it('get separate accounts when the provider sends no email', async () => {
    const a = await service.handleSharedCallback('facebook', { providerId: 'a', name: 'A' });
    const b = await service.handleSharedCallback('facebook', { providerId: 'b', name: 'B' });

    expect(a.user.id).not.toBe(b.user.id);
    expect(users.some((u) => u.email === '')).toBe(false);
  });

  it('are refused when the project requires email verification', async () => {
    mocks.getAuthConfig.mockResolvedValue({ disableSignup: false, requireEmailVerification: true });

    await expect(
      service.handleSharedCallback('discord', { providerId: SUBJECT, email: NEW_EMAIL })
    ).rejects.toMatchObject({ statusCode: 403, code: 'AUTH_NEED_VERIFICATION' });
    expect(users).toHaveLength(1);
  });

  it('are refused when signups are disabled', async () => {
    mocks.getAuthConfig.mockResolvedValue({ disableSignup: true, requireEmailVerification: false });

    await expect(
      service.handleSharedCallback('discord', { providerId: SUBJECT, email: NEW_EMAIL })
    ).rejects.toMatchObject({ statusCode: 403, code: 'AUTH_SIGNUP_DISABLED' });
  });
});

describe('findOrCreateThirdPartyUser', () => {
  const call = (providerId: string, email: string, options?: { emailVerified?: boolean }) =>
    service.findOrCreateThirdPartyUser('acme', providerId, email, 'Name', '', {}, options);

  it('treats an email as unverified when the caller does not say', async () => {
    await expect(call(SUBJECT, EMAIL)).rejects.toMatchObject({ statusCode: 409 });
  });

  it('never matches a blank email, even if flagged verified', async () => {
    existingUser().email = '';

    const { user } = await call(SUBJECT, '  ', { emailVerified: true });

    expect(user.id).not.toBe(EXISTING_ID);
    expect(user.emailVerified).toBe(false);
  });

  it('rejects an identity without a provider ID', async () => {
    links = [{ user_id: EXISTING_ID, provider: 'acme', provider_account_id: '' }];

    await expect(call('', EMAIL, { emailVerified: true })).rejects.toMatchObject({
      statusCode: 400,
    });
  });

  it('marks a linked account verified only for the address it holds', async () => {
    links = [{ user_id: EXISTING_ID, provider: 'acme', provider_account_id: SUBJECT }];

    await call(SUBJECT, 'other@example.com', { emailVerified: true });
    expect(existingUser().email_verified).toBe(false);

    await call(SUBJECT, EMAIL, { emailVerified: true });
    expect(existingUser().email_verified).toBe(true);
  });

  it('answers 409 when a concurrent request created the account first', async () => {
    mocks.pool.connect.mockResolvedValue({
      release: vi.fn(),
      query: async (sql: string) => {
        if (sql.includes('INSERT INTO auth.users')) {
          throw Object.assign(new Error('duplicate key'), { code: '23505' });
        }
        return { rows: [] };
      },
    });

    await expect(call(SUBJECT, 'new@example.com', { emailVerified: true })).rejects.toMatchObject({
      statusCode: 409,
      code: 'AUTH_EMAIL_EXISTS',
    });
  });
});
