import { Hono, type Context, type Next } from 'hono';
import { getPath } from 'hono/utils/url';
import { z } from 'zod';

import {
  wrapDynamicSubApp,
  type DynamicSubAppDispatcher,
} from '../shared/dynamic-subapp.ts';
import type {
  PluginControlRoutesApp,
  PluginControlRoutesRegistry,
} from './control-routes-driver.ts';
import { isSensitiveHeader } from '@floway-dev/gateway-contracts';
import {
  PluginOperationError,
  type PluginManager,
  type PluginOperationErrorCode,
} from '@floway-dev/gateway-plugins';
import {
  isValidPluginSdkTarballFilename,
  parsePluginSdkMeta,
  PLUGIN_ID_PATTERN,
  type PluginControlRoutesAuth,
  type PluginControlRoutesVars,
} from '@floway-dev/gateway-plugins-shared';
import {
  authMethodFromContext,
  gatewayRuntimeBindingsFromContext,
  userFromContext,
  zValidator,
  type AuthedContext,
  type AuthVars,
} from '@floway-dev/gateway-runtime';
import { sha256Hex } from '@floway-dev/platform';

export const PLUGINS_API_BASE_PATH = '/api/plugins';

const PLUGIN_OP_ERROR_STATUS: Readonly<Record<PluginOperationErrorCode, 400 | 404 | 409>> = {
  'invalid-archive': 400,
  'not-found': 404,
  conflict: 409,
};

const adminDirectAuthError = (c: AuthedContext): string | null => {
  if (!userFromContext(c).isAdmin) {
    return 'Admin privileges required';
  }
  if (authMethodFromContext(c) === 'api-key') {
    return 'Direct admin authentication (session or x-floway-admin-key) is required';
  }
  return null;
};

const adminDirectAuthMiddleware = async (c: AuthedContext, next: Next) => {
  const error = adminDirectAuthError(c);
  if (error !== null) return c.json({ error }, 403);
  await next();
};

const stripPluginExtPath = (request: Request): string => {
  const pathname = getPath(request);
  const idSlash = pathname.indexOf('/', `${PLUGINS_API_BASE_PATH}/`.length);
  const subPath = pathname.slice(idSlash + '/ext'.length);
  return subPath.length === 0 ? '/' : subPath;
};

const FLOWAY_DIRECT_AUTH_HEADERS: ReadonlySet<string> = new Set([
  'x-floway-session',
  'x-floway-admin-key',
]);

const isStrippedPluginExtHeader = (name: string): boolean =>
  isSensitiveHeader(name) || FLOWAY_DIRECT_AUTH_HEADERS.has(name.toLowerCase());

type StreamingRequestInit = RequestInit & { duplex?: 'half' };

const sanitizePluginExtRequest = (raw: Request): Request => {
  const url = new URL(raw.url);
  if (url.searchParams.has('key')) {
    url.searchParams.delete('key');
  }
  const headers = new Headers();
  raw.headers.forEach((value, name) => {
    if (!isStrippedPluginExtHeader(name)) {
      headers.append(name, value);
    }
  });
  const init: StreamingRequestInit = {
    method: raw.method,
    headers,
    signal: raw.signal,
  };
  if (raw.method !== 'GET' && raw.method !== 'HEAD' && raw.body !== null) {
    init.body = raw.body;
    init.duplex = 'half';
  }
  return new Request(url.toString(), init);
};

const buildPluginControlRoutesAuth = (c: AuthedContext): PluginControlRoutesAuth => {
  const user = userFromContext(c);
  return Object.freeze({
    user: Object.freeze({
      id: user.id,
      username: user.username,
      email: user.email,
      isAdmin: user.isAdmin,
    }),
    authMethod: authMethodFromContext(c),
    apiKeyId: c.get('apiKey')?.id ?? null,
  });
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
  const bytes = new Uint8Array(await c.req.arrayBuffer());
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

const toResponseBody = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => {
  if (bytes.buffer instanceof ArrayBuffer) {
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
};

const etagMatches = (ifNoneMatch: string | undefined, etag: string): boolean => {
  if (ifNoneMatch === undefined) return false;
  const bareTarget = etag.replace(/^W\//, '');
  return ifNoneMatch.split(',').some(candidate => {
    const normalized = candidate.trim();
    return normalized === '*' || normalized.replace(/^W\//, '') === bareTarget;
  });
};

// Mounted publicly at `/api/plugins/sdk` ahead of `controlPlaneAuthMiddleware`.
// These assets contain only open-source host declarations, CLI bundle, templates,
// and `SKILL.md` so coding agents and developers can fetch the skill and SDK
// tarball without pre-configuring credentials.
export const createPluginSdkRoutes = () =>
  new Hono()
    .get('/meta.json', async c => {
      const { pluginSdkAssets } = gatewayRuntimeBindingsFromContext(c);
      const bytes = await pluginSdkAssets?.readAsset('meta.json');
      if (bytes === null || bytes === undefined) {
        return c.json({ error: 'Plugin SDK is not available in this deployment.' }, 404);
      }
      const meta = parsePluginSdkMeta(JSON.parse(new TextDecoder().decode(bytes)));
      const etag = `"${await sha256Hex(bytes)}"`;
      const headers = {
        etag,
        'cache-control': 'no-cache',
        'x-content-type-options': 'nosniff',
      };
      if (etagMatches(c.req.header('if-none-match'), etag)) {
        return c.body(null, 304, headers);
      }
      return c.json(meta, 200, headers);
    })
    .get('/skill.md', async c => {
      const { pluginSdkAssets } = gatewayRuntimeBindingsFromContext(c);
      const bytes = await pluginSdkAssets?.readAsset('skill.md');
      if (bytes === null || bytes === undefined) {
        return c.json({ error: 'Plugin SDK skill guide is not available in this deployment.' }, 404);
      }
      const etag = `"${await sha256Hex(bytes)}"`;
      const headers = {
        etag,
        'cache-control': 'no-cache',
        'x-content-type-options': 'nosniff',
      };
      if (etagMatches(c.req.header('if-none-match'), etag)) {
        return c.body(null, 304, headers);
      }
      return new Response(toResponseBody(bytes), {
        status: 200,
        headers: {
          ...headers,
          'content-type': 'text/markdown; charset=utf-8',
        },
      });
    })
    .get('/tarballs/:filename', async c => {
      const filename = c.req.param('filename');
      if (!isValidPluginSdkTarballFilename(filename)) {
        return c.json({ error: 'Invalid plugin SDK tarball filename.' }, 400);
      }
      const { pluginSdkAssets } = gatewayRuntimeBindingsFromContext(c);
      const bytes = await pluginSdkAssets?.readAsset(`tarballs/${filename}`);
      if (bytes === null || bytes === undefined) {
        return c.json({ error: 'Plugin SDK tarball not found.' }, 404);
      }
      return new Response(toResponseBody(bytes), {
        status: 200,
        headers: {
          'content-type': 'application/gzip',
          'content-disposition': `attachment; filename="${filename}"`,
          'cache-control': 'public, max-age=31536000, immutable',
          'x-content-type-options': 'nosniff',
        },
      });
    });

// Mounted at `/api/plugins` behind `controlPlaneAuthMiddleware`.
// Web runtime discovery and plugin web asset reads are open to every authenticated
// user; plugin extension routes enforce their declared `controlRoutes.auth`
// policy before activating the plugin; plugin management operations require
// direct admin authentication.
export const createPluginRoutes = (
  pluginManager: PluginManager,
  controlRoutesRegistry: PluginControlRoutesRegistry,
) => {
  const wrappedSubApps = new WeakMap<PluginControlRoutesApp, DynamicSubAppDispatcher<PluginControlRoutesVars>>();

  const getOrWrapPluginExtDispatcher = (
    app: PluginControlRoutesApp,
  ): DynamicSubAppDispatcher<PluginControlRoutesVars> => {
    const cached = wrappedSubApps.get(app);
    if (cached !== undefined) return cached;

    const dispatch = wrapDynamicSubApp<PluginControlRoutesVars>(app, {
      mountPath: '/',
      getPath: stripPluginExtPath,
    });
    wrappedSubApps.set(app, dispatch);
    return dispatch;
  };

  const handlePluginExtRequest = async (c: AuthedContext<'/:id/ext' | '/:id/ext/*'>) => {
    const pluginId = c.req.param('id');
    if (!PLUGIN_ID_PATTERN.test(pluginId)) {
      return c.json({ error: 'Plugin control routes not found.' }, 404);
    }

    const bindings = gatewayRuntimeBindingsFromContext(c);
    // Check stored enablement, declared contribution, and auth policy BEFORE
    // acquiring a plugin lease so unauthorized callers cannot force lazy plugin
    // activation on Workers.
    const manifest = await pluginManager.getEnabledManifest(pluginId, bindings.repo);
    const controlRoutes = manifest?.contributions.controlRoutes;
    if (controlRoutes === undefined) {
      return c.json({ error: 'Plugin control routes not found.' }, 404);
    }

    if (controlRoutes.auth === 'admin') {
      const authError = adminDirectAuthError(c);
      if (authError !== null) {
        return c.json({ error: authError }, 403);
      }
    }

    return await pluginManager.withPluginLease(
      { controlRoutes: [pluginId] },
      () => bindings,
      async () => {
        const entry = controlRoutesRegistry.get(pluginId);
        if (entry === undefined) {
          return c.json({ error: `Plugin "${pluginId}" control routes are unavailable.` }, 503);
        }
        // Re-check auth against the activated entry inside the lease so an
        // upgrade tightening `authenticated` -> `admin` cannot slip past the
        // pre-lease check.
        if (entry.auth === 'admin') {
          const authError = adminDirectAuthError(c);
          if (authError !== null) {
            return c.json({ error: authError }, 403);
          }
        }
        const dispatch = getOrWrapPluginExtDispatcher(entry.app);
        const sanitizedReq = sanitizePluginExtRequest(c.req.raw);
        return await dispatch(c, { auth: buildPluginControlRoutesAuth(c) }, sanitizedReq);
      },
    );
  };

  return new Hono<{ Variables: AuthVars }>()
    .get('/web-runtime', async c => {
      const { repo } = gatewayRuntimeBindingsFromContext(c);
      return c.json(await pluginManager.getWebRuntimeResponse(repo, buildPluginWebAssetUrl), 200);
    })
    // Mount extension routes ahead of `/:id/:sha256/assets/*` so a plugin path
    // like `/api/plugins/:id/ext/assets/foo` is never captured as `:sha256 = "ext"`.
    .all('/:id/ext', handlePluginExtRequest)
    .all('/:id/ext/*', handlePluginExtRequest)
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
      return new Response(toResponseBody(bytes), {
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
      return new Response(toResponseBody(archive.bytes), {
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
};
