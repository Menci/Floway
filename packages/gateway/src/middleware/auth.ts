import type { Context, Next } from 'hono';

import type { ApiKey, Repo, User } from '../repo/types.ts';
import { gatewayRuntimeBindingsFromContext } from '../runtime/bindings.ts';
import { getEnvOptional, timingSafeEqual } from '@floway-dev/platform';
import { resolveClientSettings, type ResolvedClientSettings } from '@floway-dev/protocols/common';

// The site name is branding the sign-in page needs before anyone authenticates.
const PUBLIC_PATHS = new Set(['/api/health', '/api/site-settings', '/favicon.ico']);
const AUTH_VALIDATE_PATHS = new Set(['/auth/login']);

// The slots auth middleware stamps on every authenticated request. All
// optional because public / login routes carry none; handlers that require
// one assert via the typed accessors below rather than reading c.get raw.
// Hono's `Variables` generic makes c.set / c.get type-checked at the key
// level once the app is built as `new Hono<{ Variables: AuthVars }>()`.
export interface AuthVars {
  apiKey: ApiKey | undefined;
  user: User | undefined;
  sessionId: string | undefined;
  clientSettings: ResolvedClientSettings | undefined;
}

// The optional `Path` generic threads a route's literal path through so
// `c.req.param('id')` narrows to `string` on routes that declare `:id`.
// Default to `string` for handlers that don't read a path param.
export type AuthedContext<Path extends string = string> = Context<{ Variables: AuthVars }, Path>;

export const authMiddleware = async (c: AuthedContext, next: Next) => {
  const path = c.req.path;
  if (PUBLIC_PATHS.has(path) && c.req.method === 'GET') return await next();
  if (AUTH_VALIDATE_PATHS.has(path) && c.req.method === 'POST') return await next();

  // Browsers cannot attach custom headers to EventSource, so the dump SSE
  // stream — the only browser-driven SSE endpoint — accepts the session
  // token as a query string instead. Path/method are pinned to the single
  // endpoint that needs it to keep the URL-leak surface narrow.
  const isDumpStreamGet = c.req.method === 'GET'
    && /^\/api\/dump\/keys\/[^/]+\/stream$/.test(path);
  const sessionToken = c.req.header('x-floway-session')
    ?? (isDumpStreamGet ? c.req.query('session') : undefined);
  if (sessionToken) {
    if (!(path.startsWith('/api/') || path.startsWith('/auth/'))) {
      return c.json({ error: 'Session tokens are only valid on dashboard routes; data-plane requests must use an API key.' }, 401);
    }
    const { repo } = gatewayRuntimeBindingsFromContext(c);
    const session = await repo.sessions.getByIdAndTouch(sessionToken);
    if (!session) return c.json({ error: 'Invalid session' }, 401);
    const user = await repo.users.getById(session.userId);
    if (!user) {
      await repo.sessions.deleteById(sessionToken);
      return c.json({ error: 'Invalid session' }, 401);
    }
    c.set('user', user);
    c.set('sessionId', sessionToken);
    return await next();
  }

  const rawKey = extractApiKey(c);
  if (!rawKey) return c.json({ error: 'Unauthorized' }, 401);

  const adminKey = getEnvOptional('ADMIN_KEY', '');
  if (adminKey) {
    const utf8 = new TextEncoder();
    if (timingSafeEqual(utf8.encode(rawKey), utf8.encode(adminKey))) {
      return c.json({ error: 'ADMIN_KEY is only valid via POST /auth/login (leave username blank).' }, 401);
    }
  }

  const resolved = await resolveAuthenticatedApiKey(gatewayRuntimeBindingsFromContext(c).repo, rawKey);
  if (resolved === null) return c.json({ error: 'Unauthorized' }, 401);
  c.set('apiKey', resolved.apiKey);
  c.set('user', resolved.user);
  c.set('clientSettings', resolved.clientSettings);
  await next();
};

// Re-resolving the presented credential at each logical WebSocket request
// revokes rotated/deleted keys and applies the current key and user policies.
export const resolveAuthenticatedApiKey = async (
  repo: Pick<Repo, 'apiKeys' | 'users' | 'clientSettings'>,
  rawKey: string,
): Promise<{
  readonly apiKey: ApiKey;
  readonly user: User;
  readonly clientSettings: ResolvedClientSettings;
} | null> => {
  const apiKey = await repo.apiKeys.findByRawKey(rawKey);
  if (!apiKey) return null;
  const user = await repo.users.getById(apiKey.userId);
  if (!user) return null;
  const clientSettings = resolveClientSettings(await repo.clientSettings.getEffectiveLayers(user.id, apiKey.id));
  return { apiKey, user, clientSettings };
};

// Normalize a present-but-empty / whitespace-only credential source to
// undefined. '' is not nullish, so without this it would latch the `??`
// fallback chain below and shadow a valid lower-priority credential — the
// request then 401s with the real key never consulted. Non-standard clients
// hit this: e.g. Xcode's Claude agent custom-endpoint workaround sends an
// empty x-api-key alongside a real Authorization: Bearer. Trimming also
// tolerates keys copy-pasted with stray surrounding whitespace.
const presentOrUndefined = (v: string | null | undefined): string | undefined => {
  const trimmed = v?.trim();
  if (!trimmed) return undefined;
  return trimmed;
};

const extractApiKey = (c: Context): string | null => {
  const url = new URL(c.req.url);
  const bearer = c.req.header('authorization')?.replace(/^Bearer\s+/i, '');
  return presentOrUndefined(url.searchParams.get('key'))
    ?? presentOrUndefined(c.req.header('x-api-key'))
    ?? presentOrUndefined(c.req.header('x-goog-api-key'))
    ?? presentOrUndefined(bearer)
    ?? null;
};

// Authenticated-route accessors. Each throws when the requested slot is
// unset so misuse surfaces immediately instead of reading silently as
// undefined. Use these instead of raw c.get so every reader goes through
// the same assertion (and the bare-Context handler signatures don't have to
// thread AuthVars typing manually).
export const apiKeyFromContext = (c: AuthedContext): ApiKey => {
  const apiKey = c.get('apiKey');
  if (!apiKey) throw new Error('apiKeyFromContext: no API key on this request; this route must be reached via API-key auth');
  return apiKey;
};

export const userFromContext = (c: AuthedContext): User => {
  const user = c.get('user');
  if (!user) throw new Error('userFromContext: no authenticated user on this request');
  return user;
};

export const sessionIdFromContext = (c: AuthedContext): string | undefined => c.get('sessionId');

export const clientSettingsFromContext = (c: AuthedContext): ResolvedClientSettings => {
  const clientSettings = c.get('clientSettings');
  if (!clientSettings) throw new Error('clientSettingsFromContext: no client settings on this request; this route must be reached via API-key auth');
  return clientSettings;
};

// A key can only narrow the subject's Model.Use grants. Sessions carry no key
// restriction, so null means the access-control resolver may consider every
// upstream before applying the user's grants.
export const effectiveUpstreamIdsFromContext = (c: AuthedContext): readonly string[] | null =>
  c.get('apiKey')?.upstreamIds ?? null;
