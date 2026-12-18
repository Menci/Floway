import { Hono, type Context } from 'hono';
import { z } from 'zod';

import {
  PluginOperationError,
  type PluginManager,
} from '@floway-dev/gateway-plugins';
import {
  adminDirectAuthMiddleware,
  gatewayRuntimeBindingsFromContext,
  isPluginsSupported,
  zValidator,
  type AuthVars,
} from '@floway-dev/gateway-runtime';

const updatePluginBody = z.object({
  enabled: z.boolean(),
}).strict();

type UploadedArchiveResult =
  | { readonly ok: true; readonly bytes: Uint8Array; readonly existingPluginId?: string }
  | { readonly ok: false; readonly error: string };

const readUploadedPluginBytes = async (c: Context): Promise<UploadedArchiveResult> => {
  const contentType = c.req.header('content-type')?.toLowerCase() ?? '';
  const queryExistingRaw = c.req.query('existingPluginId')?.trim();
  const queryExistingId = queryExistingRaw !== undefined && queryExistingRaw.length > 0
    ? queryExistingRaw
    : undefined;

  if (contentType.includes('multipart/form-data')) {
    let formData: FormData;
    try {
      formData = await c.req.formData();
    } catch {
      return { ok: false, error: 'Invalid multipart/form-data payload' };
    }
    const file = formData.get('file');
    if (file === null || typeof file === 'string' || typeof file.arrayBuffer !== 'function') {
      return { ok: false, error: 'Missing plugin archive file field "file"' };
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.byteLength === 0) {
      return { ok: false, error: 'Plugin archive file is empty' };
    }
    const formExistingIdRaw = formData.get('existingPluginId');
    const formExistingId = typeof formExistingIdRaw === 'string' && formExistingIdRaw.trim().length > 0
      ? formExistingIdRaw.trim()
      : undefined;
    const existingPluginId = formExistingId ?? queryExistingId;
    return existingPluginId !== undefined
      ? { ok: true, bytes, existingPluginId }
      : { ok: true, bytes };
  }

  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await c.req.arrayBuffer());
  } catch {
    return { ok: false, error: 'Failed to read plugin archive body' };
  }
  if (bytes.byteLength === 0) {
    return { ok: false, error: 'Plugin archive body is empty' };
  }
  return queryExistingId !== undefined
    ? { ok: true, bytes, existingPluginId: queryExistingId }
    : { ok: true, bytes };
};

const pluginOperationErrorResponse = (c: Context, error: PluginOperationError) => {
  const payload = {
    error: error.message,
    ...(error.inUse !== undefined ? { inUse: error.inUse } : {}),
    ...(error.diagnostics !== undefined ? { diagnostics: error.diagnostics } : {}),
  };
  switch (error.status) {
  case 400:
    return c.json(payload, 400);
  case 404:
    return c.json(payload, 404);
  case 409:
    return c.json(payload, 409);
  case 501:
    return c.json(payload, 501);
  }
};

const extractWebAssetPath = (fullPath: string, id: string, sha256: string): string | null => {
  const marker = `/${id}/${sha256}/assets/`;
  const markerIndex = fullPath.indexOf(marker);
  if (markerIndex < 0) return null;
  const raw = fullPath.slice(markerIndex + marker.length);
  if (raw.length === 0) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
};

// Mounted at `/api/plugins` behind `controlPlaneAuthMiddleware`.
// Web runtime discovery & asset reads are open to every authenticated dashboard
// user, while plugin inventory, validation, install, upgrade, toggle, and
// uninstall require direct admin authentication (`adminDirectAuthMiddleware`).
export const createPluginRoutes = (pluginManager: PluginManager) =>
  new Hono<{ Variables: AuthVars }>()
    .get('/web-runtime', async c => {
      const { repo } = gatewayRuntimeBindingsFromContext(c);
      return c.json(await pluginManager.getWebRuntimeResponse(repo), 200);
    })
    .get('/:id/:sha256/assets/*', async c => {
      const id = c.req.param('id');
      const sha256 = c.req.param('sha256');
      const assetPath = extractWebAssetPath(c.req.path, id, sha256);
      if (assetPath === null) {
        return c.json({ error: 'Plugin asset not found' }, 404);
      }
      const { repo, fileStore } = gatewayRuntimeBindingsFromContext(c);
      const asset = await pluginManager.readWebAsset(id, sha256, assetPath, repo, fileStore);
      if (asset === null) {
        return c.json({ error: 'Plugin asset not found' }, 404);
      }
      return new Response(new Uint8Array(asset.bytes), {
        status: 200,
        headers: {
          'content-type': asset.contentType,
          'cache-control': 'private, max-age=31536000, immutable',
          'x-content-type-options': 'nosniff',
        },
      });
    })
    .get('/', adminDirectAuthMiddleware, async c => {
      const { repo } = gatewayRuntimeBindingsFromContext(c);
      return c.json({
        supported: isPluginsSupported(),
        plugins: await pluginManager.listReports(repo),
      }, 200);
    })
    .post('/validate', adminDirectAuthMiddleware, async c => {
      const uploaded = await readUploadedPluginBytes(c);
      if (!uploaded.ok) return c.json({ error: uploaded.error }, 400);
      const { repo } = gatewayRuntimeBindingsFromContext(c);
      try {
        const report = await pluginManager.validateArchive(
          uploaded.bytes,
          repo,
          uploaded.existingPluginId !== undefined
            ? { existingPluginId: uploaded.existingPluginId }
            : undefined,
        );
        return c.json(report, 200);
      } catch (error) {
        if (error instanceof PluginOperationError) {
          return pluginOperationErrorResponse(c, error);
        }
        throw error;
      }
    })
    .post('/', adminDirectAuthMiddleware, async c => {
      if (!isPluginsSupported()) {
        return c.json({ error: 'Plugins are not supported on this runtime.' }, 501);
      }
      const uploaded = await readUploadedPluginBytes(c);
      if (!uploaded.ok) return c.json({ error: uploaded.error }, 400);
      const { repo, fileStore } = gatewayRuntimeBindingsFromContext(c);
      try {
        const report = await pluginManager.install(uploaded.bytes, repo, fileStore);
        return c.json(report, 201);
      } catch (error) {
        if (error instanceof PluginOperationError) {
          return pluginOperationErrorResponse(c, error);
        }
        throw error;
      }
    })
    .put('/:id', adminDirectAuthMiddleware, async c => {
      if (!isPluginsSupported()) {
        return c.json({ error: 'Plugins are not supported on this runtime.' }, 501);
      }
      const id = c.req.param('id');
      const uploaded = await readUploadedPluginBytes(c);
      if (!uploaded.ok) return c.json({ error: uploaded.error }, 400);
      const { repo, fileStore } = gatewayRuntimeBindingsFromContext(c);
      try {
        const report = await pluginManager.upgrade(id, uploaded.bytes, repo, fileStore);
        return c.json(report, 200);
      } catch (error) {
        if (error instanceof PluginOperationError) {
          return pluginOperationErrorResponse(c, error);
        }
        throw error;
      }
    })
    .patch('/:id', adminDirectAuthMiddleware, zValidator('json', updatePluginBody), async c => {
      const id = c.req.param('id');
      const { enabled } = c.req.valid('json');
      const { repo, fileStore } = gatewayRuntimeBindingsFromContext(c);
      try {
        const report = await pluginManager.setEnabled(id, enabled, repo, fileStore);
        return c.json(report, 200);
      } catch (error) {
        if (error instanceof PluginOperationError) {
          return pluginOperationErrorResponse(c, error);
        }
        throw error;
      }
    })
    .delete('/:id', adminDirectAuthMiddleware, async c => {
      const id = c.req.param('id');
      const { repo, fileStore } = gatewayRuntimeBindingsFromContext(c);
      try {
        await pluginManager.uninstall(id, repo, fileStore);
        return c.json({ ok: true }, 200);
      } catch (error) {
        if (error instanceof PluginOperationError) {
          return pluginOperationErrorResponse(c, error);
        }
        throw error;
      }
    });
