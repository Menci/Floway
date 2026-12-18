import type { Context, Next } from 'hono';

import { gatewayRuntimeBindingsFromContext } from '../bindings.ts';
import { resolveClientSettings, type ResolvedClientSettings } from '@floway-dev/gateway-contracts';
import { SEED_ADMIN_USER_ID, type ApiKey, type Repo, type User } from '@floway-dev/gateway-repo';
import { getEnvOptional, getRuntimeKind, timingSafeEqual } from '@floway-dev/platform';

const utf8 = new TextEncoder();

export type AuthMethod = 'session' | 'admin-key' | 'api-key';

// The slots auth middleware stamps on every authenticated request. All
// optional because public / login routes carry none; handlers that require
// one assert via the typed accessors below rather than reading c.get raw.
// Hono's `Variables` generic makes c.set / c.get type-checked at the key
// level once the app is built as `new Hono<{ Variables: AuthVars }>()`.
export interface AuthVars {
  apiKey: ApiKey | undefined;
  user: User | undefined;
  sessionId: string | undefined;
  authMethod: AuthMethod | undefined;
  clientSettings: ResolvedClientSettings | undefined;
}

// The optional `Path` generic threads a route's literal path through so
// `c.req.param('id')` narrows to `string` on routes that declare `:id`.
// Default to `string` for handlers that don't read a path param.
export type AuthedContext<Path extends string = string> = Context<{ Variables: AuthVars }, Path>;

export type ApiKeyAuthFailureReason = 'invalid_api_key' | 'api_key_disabled';

export type AuthFailureReason =
  | 'missing_credentials'
  | 'session_not_allowed'
  | 'admin_key_not_allowed'
  | 'admin_key_login_only'
  | ApiKeyAuthFailureReason;

export interface AuthFailure {
  readonly status: 401;
  readonly reason: AuthFailureReason;
  readonly message: string;
}

export type ResolvedApiKeyAuth =
  | { readonly ok: true; readonly apiKey: ApiKey; readonly user: User; readonly clientSettings: ResolvedClientSettings }
  | { readonly ok: false; readonly failure: AuthFailure & { readonly reason: ApiKeyAuthFailureReason } };

// True when this request is being served by a real deployment, false
// under `wrangler dev` locally or a Node process without
// NODE_ENV=production. The signal is split per runtime because neither
// side has a portable answer:
//
// - Node: `NODE_ENV === 'production'` via the platform env binding — the
//   operator's explicit declaration.
//
// - Cloudflare: presence of the `CF-Ray` request header. The edge always
//   attaches CF-Ray on inbound Worker requests; workerd's local inbound
//   (used by `wrangler dev`) never writes it, and miniflare does not
//   synthesize it either.
//   https://github.com/cloudflare/workerd/blob/7fa4a4bceedd2f83215a6fe584d478afbbefb0c0/src/workerd/io/io-thread-context.c%2B%2B#L28
const isProductionRequest = (c: Context): boolean => {
  if (getRuntimeKind() === 'node') return getEnvOptional('NODE_ENV', '') === 'production';
  return c.req.header('cf-ray') !== undefined;
};

export const resolveAuthenticatedAdminKey = async (
  c: Context,
  repo: Pick<Repo, 'users'>,
  presentedKey: string,
): Promise<User | null> => {
  const adminKey = getEnvOptional('ADMIN_KEY', '');
  if (adminKey) {
    if (!timingSafeEqual(utf8.encode(presentedKey), utf8.encode(adminKey))) return null;
  } else if (isProductionRequest(c)) {
    // Empty ADMIN_KEY grants zero-config passwordless admin auth on dev
    // instances (no .dev.vars needed) but would leave a production deployment
    // world-open.
    return null;
  }
  const user = await repo.users.getById(SEED_ADMIN_USER_ID);
  if (!user) throw new Error('ADMIN_KEY auth: seed admin (user 1) is missing');
  return user;
};

const extractSessionToken = (c: AuthedContext): string | undefined => {
  // Browsers cannot attach custom headers to EventSource, so the dump SSE
  // stream — the only browser-driven SSE endpoint — accepts the session
  // token as a query string instead. Path/method are pinned to the single
  // endpoint that needs it to keep the URL-leak surface narrow.
  const isDumpStreamGet = c.req.method === 'GET'
    && /^\/api\/dump\/keys\/[^/]+\/stream$/.test(c.req.path);
  return c.req.header('x-floway-session')
    ?? (isDumpStreamGet ? c.req.query('session') : undefined);
};

const authenticateApiKey = async (
  c: AuthedContext,
  missingMessage: string,
): Promise<AuthFailure | null> => {
  const rawKey = extractApiKey(c);
  if (!rawKey) {
    return { status: 401, reason: 'missing_credentials', message: missingMessage };
  }

  const adminKey = getEnvOptional('ADMIN_KEY', '');
  if (adminKey && timingSafeEqual(utf8.encode(rawKey), utf8.encode(adminKey))) {
    return {
      status: 401,
      reason: 'admin_key_login_only',
      message: 'ADMIN_KEY is only valid via the x-floway-admin-key header on control-plane routes or POST /auth/login (leave username blank).',
    };
  }

  const resolved = await resolveAuthenticatedApiKey(gatewayRuntimeBindingsFromContext(c).repo, rawKey);
  if (!resolved.ok) return resolved.failure;
  c.set('apiKey', resolved.apiKey);
  c.set('user', resolved.user);
  c.set('clientSettings', resolved.clientSettings);
  c.set('authMethod', 'api-key');
  return null;
};

export const authenticateDataPlaneRequest = async (c: AuthedContext): Promise<AuthFailure | null> => {
  if (c.req.header('x-floway-session')) {
    return {
      status: 401,
      reason: 'session_not_allowed',
      message: 'Session tokens are only valid on dashboard routes; data-plane requests must use an API key.',
    };
  }
  if (c.req.header('x-floway-admin-key') !== undefined) {
    return {
      status: 401,
      reason: 'admin_key_not_allowed',
      message: 'x-floway-admin-key is only valid on control-plane routes; data-plane requests must use an API key.',
    };
  }
  return await authenticateApiKey(c, 'Missing API key.');
};

export const controlPlaneAuthMiddleware = async (c: AuthedContext, next: Next) => {
  const sessionToken = extractSessionToken(c);
  if (sessionToken) {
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
    c.set('authMethod', 'session');
    await next();
    return;
  }

  const adminKeyHeader = c.req.header('x-floway-admin-key');
  if (adminKeyHeader !== undefined) {
    const { repo } = gatewayRuntimeBindingsFromContext(c);
    const user = await resolveAuthenticatedAdminKey(c, repo, adminKeyHeader);
    if (!user) return c.json({ error: 'Invalid admin key' }, 401);
    c.set('user', user);
    c.set('authMethod', 'admin-key');
    await next();
    return;
  }

  const failure = await authenticateApiKey(c, 'Unauthorized');
  if (failure !== null) return c.json({ error: failure.message }, failure.status);
  await next();
};

// Gates high-privilege host operations (such as installing or toggling
// executable plugins) to directly authenticated administrators — accepting
// `x-floway-session` or `x-floway-admin-key`, and rejecting both non-admins
// and API keys (even API keys owned by an admin user).
export const adminDirectAuthMiddleware = async (c: AuthedContext, next: Next) => {
  if (!userFromContext(c).isAdmin) {
    return c.json({ error: 'Admin privileges required' }, 403);
  }
  if (authMethodFromContext(c) === 'api-key') {
    return c.json({ error: 'Direct admin authentication (session or x-floway-admin-key) is required' }, 403);
  }
  await next();
};

// Re-resolving the presented credential at each logical WebSocket request
// revokes rotated/deleted/disabled keys and applies current key and user
// policies and effective client settings.
export const resolveAuthenticatedApiKey = async (
  repo: Pick<Repo, 'apiKeys' | 'users' | 'clientSettings'>,
  rawKey: string,
): Promise<ResolvedApiKeyAuth> => {
  const apiKey = await repo.apiKeys.findByRawKey(rawKey);
  if (!apiKey) {
    return {
      ok: false,
      failure: { status: 401, reason: 'invalid_api_key', message: 'Invalid API key.' },
    };
  }
  const user = await repo.users.getById(apiKey.userId);
  if (!user) {
    return {
      ok: false,
      failure: { status: 401, reason: 'invalid_api_key', message: 'Invalid API key.' },
    };
  }
  if (!apiKey.enabled) {
    return {
      ok: false,
      failure: { status: 401, reason: 'api_key_disabled', message: 'API key is disabled.' },
    };
  }
  const clientSettings = resolveClientSettings(await repo.clientSettings.getEffectiveLayers(user.id, apiKey.id));
  return { ok: true, apiKey, user, clientSettings };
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

export const authMethodFromContext = (c: AuthedContext): AuthMethod => {
  const authMethod = c.get('authMethod');
  if (!authMethod) throw new Error('authMethodFromContext: no authentication method on this request');
  return authMethod;
};

export const clientSettingsFromContext = (c: AuthedContext): ResolvedClientSettings => {
  const clientSettings = c.get('clientSettings');
  if (!clientSettings) throw new Error('clientSettingsFromContext: no client settings on this request; this route must be reached via API-key auth');
  return clientSettings;
};

// A key can only narrow the subject's Model.Use grants. Session and admin-key
// requests carry no key restriction, so null means the access-control resolver
// may consider every upstream before applying the user's grants.
export const effectiveUpstreamIdsFromContext = (c: AuthedContext): readonly string[] | null =>
  c.get('apiKey')?.upstreamIds ?? null;
