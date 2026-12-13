import type { Context, Next } from 'hono';

import { gatewayRuntimeBindingsFromContext } from '../bindings.ts';
import { resolveClientSettings, type ResolvedClientSettings } from '@floway-dev/gateway-contracts';
import type { ApiKey, Repo, User } from '@floway-dev/gateway-repo';
import { getEnvOptional, timingSafeEqual } from '@floway-dev/platform';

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

export type ApiKeyAuthFailureReason = 'invalid_api_key' | 'api_key_disabled';

export type AuthFailureReason =
  | 'missing_credentials'
  | 'invalid_session'
  | 'session_not_allowed'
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

const extractSessionToken = (c: AuthedContext, allowDumpQuerySession: boolean): string | undefined => {
  // Browsers cannot attach custom headers to EventSource, so the dump SSE
  // stream — the only browser-driven SSE endpoint — accepts the session
  // token as a query string instead. Path/method are pinned to the single
  // endpoint that needs it to keep the URL-leak surface narrow.
  const isDumpStreamGet = allowDumpQuerySession
    && c.req.method === 'GET'
    && /^\/api\/dump\/keys\/[^/]+\/stream$/.test(c.req.path);
  return c.req.header('x-floway-session')
    ?? (isDumpStreamGet ? c.req.query('session') : undefined);
};

export const authenticateRequest = async (
  c: AuthedContext,
  options: { readonly allowSession: boolean },
): Promise<AuthFailure | null> => {
  const sessionToken = extractSessionToken(c, options.allowSession);
  if (sessionToken) {
    if (!options.allowSession) {
      return {
        status: 401,
        reason: 'session_not_allowed',
        message: 'Session tokens are only valid on dashboard routes; data-plane requests must use an API key.',
      };
    }
    const { repo } = gatewayRuntimeBindingsFromContext(c);
    const session = await repo.sessions.getByIdAndTouch(sessionToken);
    if (!session) {
      return { status: 401, reason: 'invalid_session', message: 'Invalid session' };
    }
    const user = await repo.users.getById(session.userId);
    if (!user) {
      await repo.sessions.deleteById(sessionToken);
      return { status: 401, reason: 'invalid_session', message: 'Invalid session' };
    }
    c.set('user', user);
    c.set('sessionId', sessionToken);
    return null;
  }

  const rawKey = extractApiKey(c);
  if (!rawKey) {
    return {
      status: 401,
      reason: 'missing_credentials',
      message: options.allowSession ? 'Unauthorized' : 'Missing API key.',
    };
  }

  const adminKey = getEnvOptional('ADMIN_KEY', '');
  if (adminKey) {
    const utf8 = new TextEncoder();
    if (timingSafeEqual(utf8.encode(rawKey), utf8.encode(adminKey))) {
      return {
        status: 401,
        reason: 'admin_key_login_only',
        message: 'ADMIN_KEY is only valid via POST /auth/login (leave username blank).',
      };
    }
  }

  const resolved = await resolveAuthenticatedApiKey(gatewayRuntimeBindingsFromContext(c).repo, rawKey);
  if (!resolved.ok) return resolved.failure;
  c.set('apiKey', resolved.apiKey);
  c.set('user', resolved.user);
  c.set('clientSettings', resolved.clientSettings);
  return null;
};

export const controlPlaneAuthMiddleware = async (c: AuthedContext, next: Next) => {
  const failure = await authenticateRequest(c, { allowSession: true });
  if (failure !== null) return c.json({ error: failure.message }, failure.status);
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
