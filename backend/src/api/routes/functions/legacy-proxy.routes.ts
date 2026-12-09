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

    // The request must stay on the functions runtime host.
    if (targetUrl.origin !== new URL(baseUrl).origin) {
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
    // otherwise make this server fetch it. The 3xx goes back to the caller.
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
    const responseHeaders: Record<string, string> = {};
    for (const [key, value] of response.headers.entries()) {
      if (['transfer-encoding', 'content-length', 'connection', 'content-encoding'].includes(key)) {
        continue;
      }
      responseHeaders[key] = value;
    }

    res
      .status(response.status)
      .set(responseHeaders)
      .set('Access-Control-Allow-Origin', '*')
      .send(responseBody);
  } catch (error) {
    logger.error('Failed to proxy function', { slug, error: String(error) });
    res.status(502).json({ error: error instanceof Error ? error.message : String(error) });
  }
}
