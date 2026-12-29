import type { Request, Response } from 'express';
import fetch from 'node-fetch';
import { FUNCTION_SLUG_PATTERN } from '@insforge/shared-schemas';
import { FunctionService } from '@/services/functions/function.service.js';
import { appConfig } from '@/infra/config/app.config.js';
import logger from '@/utils/logger.js';

function sendFunctionNotFound(res: Response): void {
  res.status(404).json({ error: 'Function not found' });
}

/**
 * A Location that points back at the functions runtime is an internal address
 * the caller cannot reach. When it names exactly one function ("/<slug>"),
 * rewrite it to /functions/<slug> on this server, the only path this proxy
 * serves. Any other Location goes back unchanged; this server never fetches it.
 */
function rewriteRuntimeLocation(location: string, targetUrl: URL, runtimeOrigin: string): string {
  let resolved: URL;
  try {
    resolved = new URL(location, targetUrl);
  } catch {
    return location;
  }
  if (resolved.origin !== runtimeOrigin) {
    return location;
  }
  const slug = resolved.pathname.slice(1);
  if (!FUNCTION_SLUG_PATTERN.test(slug)) {
    return location;
  }
  return `/functions/${slug}${resolved.search}${resolved.hash}`;
}

/**
 * Legacy `/functions/:slug` proxy: forwards the request to the Deno Deploy
 * deployment, or to the local runtime when Subhosting is not configured.
 */
export async function handleLegacyFunctionProxy(req: Request, res: Response): Promise<void> {
  const { slug } = req.params;

  // Express decodes route params, so an encoded "/" or "\" arrives here as a
  // real separator. Only a well-formed function slug may become the target path.
  if (typeof slug !== 'string' || !FUNCTION_SLUG_PATTERN.test(slug)) {
    sendFunctionNotFound(res);
    return;
  }

  try {
    const functionService = FunctionService.getInstance();
    const localRuntime = appConfig.functions.denoRuntimeUrl;

    // Get target base URL: prefer Subhosting deployment, fallback to local runtime
    const baseUrl =
      (functionService.isSubhostingConfigured() && (await functionService.getDeploymentUrl())) ||
      localRuntime;

    // Build target URL with query string
    const targetUrl = new URL(`/${slug}`, baseUrl);
    const runtimeOrigin = new URL(baseUrl).origin;

    // The request must stay on the functions runtime host.
    if (targetUrl.origin !== runtimeOrigin) {
      sendFunctionNotFound(res);
      return;
    }

    targetUrl.search = new URL(req.url, `http://${req.headers.host}`).search;

    // Build headers, filtering out non-string values and overriding host
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (typeof value === 'string') {
        headers[key] = value;
      }
    }
    headers.host = targetUrl.host;

    // Do not follow redirects. A function that answers with a redirect to an
    // internal address (for example the instance metadata service) would
    // otherwise make this server fetch it. The 3xx goes back to the caller,
    // with a Location on the runtime rewritten below.
    const response = await fetch(targetUrl, {
      method: req.method,
      headers,
      body: ['GET', 'HEAD'].includes(req.method) ? undefined : JSON.stringify(req.body),
      redirect: 'manual',
    });

    // Read response as raw bytes to preserve binary data (images, PDFs, etc.)
    const responseBody = Buffer.from(await response.arrayBuffer());

    // Forward response headers, excluding:
    // - transfer-encoding, content-length: recalculated by Express
    // - connection: hop-by-hop header
    // - content-encoding: node-fetch already decompresses the response,
    //   so we must not tell the client it's still compressed
    // - access-control-allow-origin/-credentials: corsMiddleware has already
    //   decided these for the request's Origin. A function's own CORS headers
    //   must not reopen a configured allowlist on this route.
    const responseHeaders: Record<string, string> = {};
    for (const [key, value] of response.headers.entries()) {
      if (
        [
          'transfer-encoding',
          'content-length',
          'connection',
          'content-encoding',
          'access-control-allow-origin',
          'access-control-allow-credentials',
        ].includes(key)
      ) {
        continue;
      }
      responseHeaders[key] =
        key === 'location' ? rewriteRuntimeLocation(value, targetUrl, runtimeOrigin) : value;
    }

    res.status(response.status).set(responseHeaders).send(responseBody);
  } catch (error) {
    // The error text can name the runtime host and port. Keep it in the log.
    logger.error('Failed to proxy function', { slug, error: String(error) });
    res.status(502).json({ error: 'Failed to proxy function' });
  }
}
