import { Hono, type Context, type Next } from 'hono';
import { z } from 'zod';

import {
  PluginOperationError,
  type PluginManager,
  type PluginOperationErrorCode,
} from '@floway-dev/gateway-plugins';
import {
  authMethodFromContext,
  gatewayRuntimeBindingsFromContext,
  userFromContext,
  zValidator,
  type AuthedContext,
  type AuthVars,
} from '@floway-dev/gateway-runtime';

export const PLUGINS_API_BASE_PATH = '/api/plugins';

const PLUGIN_OP_ERROR_STATUS: Readonly<Record<PluginOperationErrorCode, 400 | 404 | 409>> = {
  'invalid-archive': 400,
  'not-found': 404,
  conflict: 409,
};

const adminDirectAuthMiddleware = async (c: AuthedContext, next: Next) => {
  if (!userFromContext(c).isAdmin) {
    return c.json({ error: 'Admin privileges required' }, 403);
  }
  if (authMethodFromContext(c) === 'api-key') {
    return c.json({ error: 'Direct admin authentication (session or x-floway-admin-key) is required' }, 403);
  }
  await next();
};

const contentTypeForAssetPath = (assetPath: string): string => {
  const lower = assetPath.toLowerCase();
  if (lower.endsWith('.mjs') || lower.endsWith('.js')) return 'text/javascript; charset=utf-8';
  if (lower.endsWith('.css')) return 'text/css; charset=utf-8';
  if (lower.endsWith('.json')) return 'application/json; charset=utf-8';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.woff2')) return 'font/woff2';
  return 'application/octet-stream';
};

const updatePluginBody = z.object({
  enabled: z.boolean(),
}).strict();

type UploadedArchiveResult =
  | { readonly ok: true; readonly bytes: Uint8Array }
  | { readonly ok: false; readonly error: string };

const buildPluginWebAssetUrl = (
  pluginId: string,
  sha256: string,
  assetPath: string,
): string => {
  const encodedPath = assetPath.split('/').map(encodeURIComponent).join('/');
  return `${PLUGINS_API_BASE_PATH}/${encodeURIComponent(pluginId)}/${encodeURIComponent(sha256)}/assets/${encodedPath}`;
};

const parsePluginWebAssetPath = (
  fullPath: string,
  pluginId: string,
  sha256: string,
): string | null => {
  const prefix = `${PLUGINS_API_BASE_PATH}/${encodeURIComponent(pluginId)}/${encodeURIComponent(sha256)}/assets/`;
  if (!fullPath.startsWith(prefix)) return null;
  const raw = fullPath.slice(prefix.length);
  if (raw.length === 0) return null;

  const decodedSegments: string[] = [];
  for (const segment of raw.split('/')) {
    if (segment.length === 0) return null;
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return null;
    }
    if (decoded.includes('/')) return null;
    decodedSegments.push(decoded);
  }
  return decodedSegments.join('/');
};

const readUploadedPluginBytes = async (c: Context): Promise<UploadedArchiveResult> => {
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await c.req.arrayBuffer());
  } catch {
    return { ok: false, error: 'Failed to read plugin archive body' };
  }
  if (bytes.byteLength === 0) {
    return { ok: false, error: 'Plugin archive body is empty' };
  }
  return { ok: true, bytes };
};

const handlePluginOp = async <T extends Response>(
  c: Context,
  fn: () => Promise<T>,
) => {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof PluginOperationError) {
      return c.json({
        error: error.message,
        ...(error.inUse !== undefined ? { inUse: error.inUse } : {}),
        ...(error.diagnostics !== undefined ? { diagnostics: error.diagnostics } : {}),
      }, PLUGIN_OP_ERROR_STATUS[error.code]);
    }
    throw error;
  }
};

// Mounted at `/api/plugins` behind `controlPlaneAuthMiddleware`.
// Web runtime discovery and asset reads are open to every authenticated user;
// plugin management operations require direct admin authentication.
export const createPluginRoutes = (pluginManager: PluginManager) =>
  new Hono<{ Variables: AuthVars }>()
    .get('/web-runtime', async c => {
      const { repo } = gatewayRuntimeBindingsFromContext(c);
      return c.json(await pluginManager.getWebRuntimeResponse(repo, buildPluginWebAssetUrl), 200);
    })
    .get('/:id/:sha256/assets/*', async c => {
      const id = c.req.param('id');
      const sha256 = c.req.param('sha256');
      const assetPath = parsePluginWebAssetPath(new URL(c.req.url).pathname, id, sha256);
      if (assetPath === null) {
        return c.json({ error: 'Plugin asset not found' }, 404);
      }
      const { repo, fileStore } = gatewayRuntimeBindingsFromContext(c);
      const bytes = await pluginManager.readWebAsset(id, sha256, assetPath, repo, fileStore);
      if (bytes === null) {
        return c.json({ error: 'Plugin asset not found' }, 404);
      }
      return new Response(new Uint8Array(bytes), {
        status: 200,
        headers: {
          'content-type': contentTypeForAssetPath(assetPath),
          'cache-control': 'private, max-age=31536000, immutable',
          'x-content-type-options': 'nosniff',
        },
      });
    })
    .get('/', adminDirectAuthMiddleware, async c => {
      const { repo } = gatewayRuntimeBindingsFromContext(c);
      return c.json({
        plugins: await pluginManager.listReports(repo),
      }, 200);
    })
    .get('/:id/archive', adminDirectAuthMiddleware, async c => {
      const id = c.req.param('id');
      const { repo, fileStore } = gatewayRuntimeBindingsFromContext(c);
      const archive = await pluginManager.readArchive(id, repo, fileStore);
      if (archive === null) {
        return c.json({ error: `Plugin "${id}" archive not found.` }, 404);
      }
      return new Response(new Uint8Array(archive.bytes), {
        status: 200,
        headers: {
          'content-type': 'application/octet-stream',
          'content-disposition': `attachment; filename="${archive.filename}"`,
          'cache-control': 'private, no-store',
          'x-content-type-options': 'nosniff',
        },
      });
    })
    .post('/validate', adminDirectAuthMiddleware, async c => {
      const uploaded = await readUploadedPluginBytes(c);
      if (!uploaded.ok) return c.json({ error: uploaded.error }, 400);
      const { repo } = gatewayRuntimeBindingsFromContext(c);
      return await handlePluginOp(c, async () =>
        c.json(await pluginManager.validateArchive(uploaded.bytes, repo), 200));
    })
    .post('/', adminDirectAuthMiddleware, async c => {
      const uploaded = await readUploadedPluginBytes(c);
      if (!uploaded.ok) return c.json({ error: uploaded.error }, 400);
      const { repo, fileStore } = gatewayRuntimeBindingsFromContext(c);
      return await handlePluginOp(c, async () => {
        const result = await pluginManager.installOrUpdate(uploaded.bytes, repo, fileStore);
        return c.json(result.report, result.created ? 201 : 200);
      });
    })
    .patch('/:id', adminDirectAuthMiddleware, zValidator('json', updatePluginBody), async c => {
      const id = c.req.param('id');
      const { enabled } = c.req.valid('json');
      const { repo, fileStore } = gatewayRuntimeBindingsFromContext(c);
      return await handlePluginOp(c, async () =>
        c.json(await pluginManager.setEnabled(id, enabled, repo, fileStore), 200));
    })
    .delete('/:id', adminDirectAuthMiddleware, async c => {
      const id = c.req.param('id');
      const { repo, fileStore } = gatewayRuntimeBindingsFromContext(c);
      return await handlePluginOp(c, async () => {
        await pluginManager.uninstall(id, repo, fileStore);
        return c.json({ ok: true }, 200);
      });
    });
