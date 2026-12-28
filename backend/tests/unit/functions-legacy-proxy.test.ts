import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';

const { fetchMock, isSubhostingConfiguredMock, getDeploymentUrlMock } = vi.hoisted(() => ({
  fetchMock: vi.fn(),
  isSubhostingConfiguredMock: vi.fn(),
  getDeploymentUrlMock: vi.fn(),
}));

vi.mock('node-fetch', () => ({ default: fetchMock }));

vi.mock('../../src/services/functions/function.service.js', () => ({
  FunctionService: {
    getInstance: () => ({
      isSubhostingConfigured: isSubhostingConfiguredMock,
      getDeploymentUrl: getDeploymentUrlMock,
    }),
  },
}));

vi.mock('../../src/infra/config/app.config.js', () => ({
  appConfig: {
    functions: { denoRuntimeUrl: 'http://deno-runtime:7133' },
  },
}));

vi.mock('../../src/utils/logger.js', () => ({
  default: {
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  },
}));

import { handleLegacyFunctionProxy } from '../../src/api/routes/functions/legacy-proxy.routes.js';

function createApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.all('/functions/:slug', handleLegacyFunctionProxy);
  return app;
}

function runtimeResponse(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/plain', 'x-function-header': 'kept' },
  });
}

describe('legacy /functions/:slug proxy', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    isSubhostingConfiguredMock.mockReturnValue(false);
    getDeploymentUrlMock.mockResolvedValue(null);
    fetchMock.mockImplementation(() => Promise.resolve(runtimeResponse('from runtime')));
  });

  describe('rejects slugs that are not plain function slugs', () => {
    it.each([
      ['an encoded slash that changes the target host', '%2F169.254.169.254%2Flatest%2Fmeta-data'],
      ['an encoded backslash that changes the target host', '%5C169.254.169.254%5Clatest'],
      ['a parent directory segment', '..%2F..%2Fadmin'],
      ['a double dot inside the slug', 'hello..world'],
      ['an at sign before a host name', '%40evil.com'],
      ['user info and a host name', 'user%40evil.com'],
      ['a colon', 'localhost%3A8080'],
      ['a scheme', 'http%3A%2F%2Fexample.com'],
      ['a dot', 'hello.world'],
      ['an encoded space', 'hello%20world'],
    ])('rejects %s', async (_label, encodedSlug) => {
      const res = await request(createApp()).get(`/functions/${encodedSlug}`);

      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: 'Function not found' });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('rejects a slug that changes the target host for every method', async () => {
      const app = createApp();
      for (const method of ['post', 'put', 'patch', 'delete'] as const) {
        const res = await request(app)
          [method]('/functions/%2F169.254.169.254%2Flatest')
          .send({ key: 'value' });
        expect(res.status).toBe(404);
      }
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('rejects a slug that changes the target host when Subhosting is configured', async () => {
      isSubhostingConfiguredMock.mockReturnValue(true);
      getDeploymentUrlMock.mockResolvedValue('https://app-123.deno.dev');

      const res = await request(createApp()).get('/functions/%2F%2Fexample.com%2Fpath');

      expect(res.status).toBe(404);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('proxies valid slugs', () => {
    it('forwards a GET to the local runtime with the query string', async () => {
      const res = await request(createApp())
        .get('/functions/hello-world_2?name=insforge&n=1')
        .set('x-custom', 'abc');

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [target, init] = fetchMock.mock.calls[0] as [URL, Record<string, unknown>];
      expect(target.toString()).toBe('http://deno-runtime:7133/hello-world_2?name=insforge&n=1');
      expect(init.method).toBe('GET');
      expect(init.body).toBeUndefined();
      const headers = init.headers as Record<string, string>;
      expect(headers.host).toBe('deno-runtime:7133');
      expect(headers['x-custom']).toBe('abc');

      expect(res.status).toBe(200);
      expect(res.text).toBe('from runtime');
      expect(res.headers['x-function-header']).toBe('kept');
      // CORS is decided by corsMiddleware, which this test app does not mount.
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
    });

    it("does not forward a function's own CORS headers", async () => {
      fetchMock.mockImplementation(() =>
        Promise.resolve(
          new Response('from runtime', {
            headers: {
              'access-control-allow-origin': '*',
              'access-control-allow-credentials': 'true',
              'x-function-header': 'kept',
            },
          })
        )
      );

      const res = await request(createApp()).get('/functions/hello');

      expect(res.status).toBe(200);
      expect(res.headers['x-function-header']).toBe('kept');
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
      expect(res.headers['access-control-allow-credentials']).toBeUndefined();
    });

    it('forwards a POST body as JSON and passes the runtime status through', async () => {
      fetchMock.mockImplementation(() => Promise.resolve(runtimeResponse('created', 201)));

      const res = await request(createApp()).post('/functions/create-item').send({ id: 7 });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [target, init] = fetchMock.mock.calls[0] as [URL, Record<string, unknown>];
      expect(target.toString()).toBe('http://deno-runtime:7133/create-item');
      expect(init.method).toBe('POST');
      expect(init.body).toBe(JSON.stringify({ id: 7 }));
      expect(res.status).toBe(201);
      expect(res.text).toBe('created');
    });

    it('forwards to the Subhosting deployment when it is configured', async () => {
      isSubhostingConfiguredMock.mockReturnValue(true);
      getDeploymentUrlMock.mockResolvedValue('https://app-123.deno.dev');

      const res = await request(createApp()).get('/functions/hello');

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [target, init] = fetchMock.mock.calls[0] as [URL, Record<string, unknown>];
      expect(target.toString()).toBe('https://app-123.deno.dev/hello');
      expect((init.headers as Record<string, string>).host).toBe('app-123.deno.dev');
      expect(res.status).toBe(200);
    });

    it('returns 502 without the runtime address when the runtime cannot be reached', async () => {
      fetchMock.mockImplementation(() =>
        Promise.reject(
          new Error(
            'request to http://deno-runtime:7133/hello failed, reason: connect ECONNREFUSED'
          )
        )
      );

      const res = await request(createApp()).get('/functions/hello');

      expect(res.status).toBe(502);
      expect(res.body).toEqual({ error: 'Failed to proxy function' });
      expect(res.text).not.toContain('deno-runtime');
    });
  });

  describe('redirects from the runtime', () => {
    it('asks fetch not to follow redirects', async () => {
      await request(createApp()).get('/functions/hello');

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [, init] = fetchMock.mock.calls[0] as [URL, Record<string, unknown>];
      expect(init.redirect).toBe('manual');
    });

    it('returns a redirect to an internal address to the caller without fetching it', async () => {
      fetchMock.mockImplementation(() =>
        Promise.resolve(
          new Response(null, {
            status: 302,
            headers: { location: 'http://169.254.169.254/latest/meta-data/' },
          })
        )
      );

      const res = await request(createApp()).get('/functions/hello');

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(res.status).toBe(302);
      expect(res.headers.location).toBe('http://169.254.169.254/latest/meta-data/');
    });

    function redirectTo(location: string, status = 302): void {
      fetchMock.mockImplementation(() =>
        Promise.resolve(new Response(null, { status, headers: { location } }))
      );
    }

    it.each([
      [
        'an absolute URL on the local runtime',
        'http://deno-runtime:7133/other?q=1',
        '/functions/other?q=1',
      ],
      ['an absolute path', '/other?q=1#top', '/functions/other?q=1#top'],
      ['a path relative to the function', 'other', '/functions/other'],
    ])('rewrites %s to a path under /functions', async (_label, location, expected) => {
      redirectTo(location);

      const res = await request(createApp()).get('/functions/hello');

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(res.status).toBe(302);
      expect(res.headers.location).toBe(expected);
    });

    it('rewrites a Location on the Subhosting deployment to a path under /functions', async () => {
      isSubhostingConfiguredMock.mockReturnValue(true);
      getDeploymentUrlMock.mockResolvedValue('https://app-123.deno.dev');
      redirectTo('https://app-123.deno.dev/next', 307);

      const res = await request(createApp()).post('/functions/hello').send({});

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(res.status).toBe(307);
      expect(res.headers.location).toBe('/functions/next');
    });

    it.each([
      ['an external URL', 'https://example.com/callback?code=abc'],
      ['a different port on the runtime host', 'http://deno-runtime:8080/admin'],
      ['a protocol-relative URL', '//example.com/path'],
      ['a nested path on the runtime', '/hello/step2'],
      ['an absolute nested URL on the runtime', 'http://deno-runtime:7133/hello/step2?q=1'],
      ['the runtime root', 'http://deno-runtime:7133/'],
      ['a runtime path that is not a valid slug', '/hello.world'],
    ])('returns %s unchanged', async (_label, location) => {
      redirectTo(location);

      const res = await request(createApp()).get('/functions/hello');

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(res.status).toBe(302);
      expect(res.headers.location).toBe(location);
    });

    it('returns a nested path on the Subhosting deployment unchanged', async () => {
      isSubhostingConfiguredMock.mockReturnValue(true);
      getDeploymentUrlMock.mockResolvedValue('https://app-123.deno.dev');
      redirectTo('https://app-123.deno.dev/hello/next');

      const res = await request(createApp()).get('/functions/hello');

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(res.status).toBe(302);
      expect(res.headers.location).toBe('https://app-123.deno.dev/hello/next');
    });
  });
});
