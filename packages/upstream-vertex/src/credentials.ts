import { readVertexUpstreamState, type VertexAccessTokenEntry, type VertexUpstreamState } from './state.ts';
import type { Fetcher } from '@floway-dev/http';
import { err, headersFromWebHeaders, ok } from '@floway-dev/pipeline';
import { base64ToBytes, bytesToBase64, type BufferedHttpBody } from '@floway-dev/protocols/common';
import {
  createOAuthFlightRegistry,
  formatBufferedBodySnippet,
  isRecord,
  parseBufferedHttpBody,
  type OAuthDetach,
  type OperationErrorResponse,
  type UpstreamRuntimeRepo,
} from '@floway-dev/upstream';

// Self-contained `application_default_credentials.json` types the gateway can
// exchange directly: `authorized_user` (written by
// `gcloud auth application-default login`) and `service_account` keys.
// Types requiring a local token source or secondary credential (such as
// `external_account` and impersonation) are not supported.
// https://cloud.google.com/docs/authentication/application-default-credentials
export type VertexCredentials =
  | {
    type: 'authorized_user';
    clientId: string;
    clientSecret: string;
    refreshToken: string;
    quotaProjectId?: string;
    tokenUri: string;
  }
  | {
    type: 'service_account';
    clientEmail: string;
    privateKey: string;
    privateKeyId?: string;
    projectId?: string;
    tokenUri: string;
  };

// Google's OAuth 2.0 token endpoints in the default `googleapis.com` universe:
// current ADC and service account keys use `oauth2.googleapis.com/token`, while
// older service account JSON files carry `accounts.google.com/o/oauth2/token`.
// https://developers.google.com/identity/protocols/oauth2/web-server#offline
// https://developers.google.com/identity/protocols/oauth2/service-account#httprest
const GOOGLE_TOKEN_URI = 'https://oauth2.googleapis.com/token';
const ALLOWED_GOOGLE_TOKEN_URIS = new Set([
  GOOGLE_TOKEN_URI,
  'https://accounts.google.com/o/oauth2/token',
]);

// https://developers.google.com/identity/protocols/oauth2/scopes#aiplatform
const CLOUD_PLATFORM_SCOPE = 'https://www.googleapis.com/auth/cloud-platform';

// A credential outside the default universe addresses other hosts than the
// ones this upstream builds.
// https://github.com/googleapis/google-auth-library-nodejs/blob/a95b8272197f35453d1647eed85be475d51474c9/src/auth/authclient.ts#L151
const DEFAULT_UNIVERSE_DOMAIN = 'googleapis.com';

const PKCS8_PEM = /^-----BEGIN PRIVATE KEY-----([\s\S]+?)-----END PRIVATE KEY-----\s*$/;

const LABEL = 'vertex upstream config: credentials';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const requiredString = (document: Record<string, unknown>, field: string): string => {
  const value = document[field];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`Malformed ${LABEL}: ${field} must be a non-empty string`);
  }
  return value;
};

const optionalString = (document: Record<string, unknown>, field: string): string | undefined => {
  const value = document[field];
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') throw new Error(`Malformed ${LABEL}: ${field} must be a string`);
  return value;
};

const tokenUriField = (document: Record<string, unknown>): string => {
  const value = optionalString(document, 'token_uri') ?? GOOGLE_TOKEN_URI;
  let url: URL;
  try {
    url = new URL(value);
  } catch (cause) {
    throw new Error(`Malformed ${LABEL}: token_uri must be a Google OAuth token endpoint`, { cause });
  }
  const normalized = `${url.origin}${url.pathname}`;
  if (url.search !== '' || url.hash !== '' || !ALLOWED_GOOGLE_TOKEN_URIS.has(normalized)) {
    throw new Error(`Malformed ${LABEL}: token_uri ${value} is not an allowed Google OAuth token endpoint`);
  }
  return normalized;
};

export const parseVertexCredentials = (raw: string): VertexCredentials => {
  let document: unknown;
  try {
    document = JSON.parse(raw);
  } catch (cause) {
    throw new Error(`Malformed ${LABEL}: must be the JSON document of application_default_credentials.json`, { cause });
  }
  if (!isRecord(document)) throw new Error(`Malformed ${LABEL}: must be a JSON object`);

  const universe = optionalString(document, 'universe_domain');
  if (universe !== undefined && universe !== DEFAULT_UNIVERSE_DOMAIN) {
    throw new Error(`Malformed ${LABEL}: universe_domain ${universe} is not supported`);
  }

  const type = document.type;
  if (type === 'authorized_user') {
    const quotaProjectId = optionalString(document, 'quota_project_id');
    return {
      type,
      clientId: requiredString(document, 'client_id'),
      clientSecret: requiredString(document, 'client_secret'),
      refreshToken: requiredString(document, 'refresh_token'),
      ...(quotaProjectId !== undefined ? { quotaProjectId } : {}),
      tokenUri: tokenUriField(document),
    };
  }
  if (type === 'service_account') {
    const privateKey = requiredString(document, 'private_key');
    const pemMatch = PKCS8_PEM.exec(privateKey.trim());
    if (!pemMatch || pemMatch[1]!.replace(/\s+/g, '') === '') {
      throw new Error(`Malformed ${LABEL}: private_key must be a PKCS #8 PEM key`);
    }
    const privateKeyId = optionalString(document, 'private_key_id');
    const projectId = optionalString(document, 'project_id');
    return {
      type,
      clientEmail: requiredString(document, 'client_email'),
      privateKey,
      ...(privateKeyId !== undefined ? { privateKeyId } : {}),
      ...(projectId !== undefined ? { projectId } : {}),
      tokenUri: tokenUriField(document),
    };
  }
  throw new Error(`Malformed ${LABEL}: type must be authorized_user or service_account, got ${typeof type === 'string' ? type : typeof type}`);
};

export const credentialsProjectId = (credentials: VertexCredentials): string | undefined =>
  credentials.type === 'service_account' ? credentials.projectId : credentials.quotaProjectId;

// A user credential bills API calls to its quota project, which Google reads
// from this header; when the ADC document names none, fall back to the
// configured Vertex project so Google does not reject the call with 403.
// https://cloud.google.com/docs/authentication/rest#set-billing-project
export const credentialsRequestHeaders = (credentials: VertexCredentials, projectId: string): [string, string][] =>
  credentials.type === 'authorized_user'
    ? [['x-goog-user-project', credentials.quotaProjectId ?? projectId]]
    : [];

const base64Url = (bytes: Uint8Array): string =>
  bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const base64UrlJson = (value: object): string => base64Url(textEncoder.encode(JSON.stringify(value)));

// Maximum service-account JWT assertion lifetime Google accepts (1 hour).
// https://developers.google.com/identity/protocols/oauth2/service-account#httprest
const JWT_LIFETIME_SECONDS = 3600;

const serviceAccountAssertion = async (credentials: Extract<VertexCredentials, { type: 'service_account' }>, nowSeconds: number): Promise<string> => {
  const body = PKCS8_PEM.exec(credentials.privateKey.trim())![1]!.replace(/\s+/g, '');
  const key = await crypto.subtle.importKey(
    'pkcs8',
    base64ToBytes(body),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const header = credentials.privateKeyId !== undefined
    ? { alg: 'RS256', typ: 'JWT', kid: credentials.privateKeyId }
    : { alg: 'RS256', typ: 'JWT' };
  const signingInput = `${base64UrlJson(header)}.${base64UrlJson({
    iss: credentials.clientEmail,
    scope: CLOUD_PLATFORM_SCOPE,
    aud: credentials.tokenUri,
    iat: nowSeconds,
    exp: nowSeconds + JWT_LIFETIME_SECONDS,
  })}`;
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, textEncoder.encode(signingInput));
  return `${signingInput}.${base64Url(new Uint8Array(signature))}`;
};

const tokenRequestBody = async (credentials: VertexCredentials, nowSeconds: number): Promise<URLSearchParams> => {
  if (credentials.type === 'authorized_user') {
    // https://developers.google.com/identity/protocols/oauth2/web-server#offline
    return new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: credentials.clientId,
      client_secret: credentials.clientSecret,
      refresh_token: credentials.refreshToken,
    });
  }
  // https://developers.google.com/identity/protocols/oauth2/service-account#httprest
  return new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion: await serviceAccountAssertion(credentials, nowSeconds),
  });
};

export class VertexTokenExchangeError extends Error {
  override readonly name = 'VertexTokenExchangeError';
  readonly status: number;
  readonly body: BufferedHttpBody;
  readonly headers: Headers;
  readonly dialStartedAt?: number;

  constructor(
    status: number,
    body: BufferedHttpBody,
    headers: Headers,
    dialStartedAt?: number,
  ) {
    super(`Google OAuth token exchange failed with HTTP ${status}: ${formatBufferedBodySnippet(body)}`);
    this.status = status;
    this.body = body;
    this.headers = headers;
    if (dialStartedAt !== undefined) {
      this.dialStartedAt = dialStartedAt;
    }
  }

  toErrorResponse(): OperationErrorResponse<never> {
    return {
      'outbound.http.head': ok({
        status: this.status,
        headers: headersFromWebHeaders(this.headers),
      }),
      ...(this.dialStartedAt === undefined ? {} : { 'outbound.http.dialStartedAt': this.dialStartedAt }),
      response: err({ kind: 'raw', body: this.body }),
    };
  }
}

export interface VertexAccessTokenLease {
  readonly token: string;
  readonly freshlyMinted: boolean;
  readonly invalidate: () => Promise<void>;
}

interface EnsuredVertexAccessToken {
  readonly entry: VertexAccessTokenEntry;
  readonly freshlyMinted: boolean;
}

const REFRESH_SKEW_MS = 5 * 60 * 1000;

// Two-level Vertex access token cache: an in-process memo keyed by
// `(upstreamId, version)` so config edits invalidate immediately without
// retaining raw secrets as map keys, backed by `upstreams.state_json` for
// cross-isolate and restart reuse.
const IN_PROCESS_TTL_MS = 60_000;
const inProcessTokenCache = new Map<string, { entry: VertexAccessTokenEntry; cachedAt: number; version: number }>();
const oauthFlights = createOAuthFlightRegistry();

const isAccessTokenFresh = (entry: VertexAccessTokenEntry): boolean =>
  entry.expiresAt > Date.now() + REFRESH_SKEW_MS;

const mintAccessToken = async (
  credentials: VertexCredentials,
  fetcher: Fetcher,
  signal?: AbortSignal,
): Promise<VertexAccessTokenEntry> => {
  const now = Date.now();
  const body = (await tokenRequestBody(credentials, Math.floor(now / 1000))).toString();
  const dialStartedAt = performance.now();
  const response = await fetcher(credentials.tokenUri, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body,
    ...(signal === undefined ? {} : { signal }),
  });
  const rawBytes = new Uint8Array(await response.arrayBuffer());
  if (!response.ok) {
    const parsedBody = parseBufferedHttpBody(rawBytes, response.headers.get('content-type'));
    throw new VertexTokenExchangeError(response.status, parsedBody, new Headers(response.headers), dialStartedAt);
  }
  const text = textDecoder.decode(rawBytes);
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch (cause) {
    throw new Error(`Google OAuth token exchange returned a non-JSON body (HTTP ${response.status}): ${text}`, { cause });
  }
  if (
    !isRecord(payload)
    || typeof payload.access_token !== 'string'
    || payload.access_token === ''
    || typeof payload.expires_in !== 'number'
    || !Number.isFinite(payload.expires_in)
    || payload.expires_in <= 0
  ) {
    throw new Error(`Google OAuth token exchange returned invalid token payload: ${text}`);
  }
  return { token: payload.access_token, expiresAt: now + payload.expires_in * 1000 };
};

export interface AcquireVertexAccessTokenArgs {
  readonly upstreamId: string;
  readonly version: number;
  readonly credentials: VertexCredentials;
  readonly fetcher: Fetcher;
  readonly repo: UpstreamRuntimeRepo;
  readonly forceRefresh?: boolean;
  readonly signal?: AbortSignal;
  readonly detach?: OAuthDetach;
  readonly onPersistError?: (error: unknown) => void;
}

export interface InvalidateVertexAccessTokenArgs {
  readonly upstreamId: string;
  readonly rejectedToken: string;
  readonly repo: UpstreamRuntimeRepo;
}

// Match `rejectedToken` before clearing so a delayed 401 cannot evict a newer
// token minted by a concurrent request.
export const invalidateVertexAccessToken = async ({
  upstreamId,
  rejectedToken,
  repo,
}: InvalidateVertexAccessTokenArgs): Promise<void> => {
  if (inProcessTokenCache.get(upstreamId)?.entry.token === rejectedToken) {
    inProcessTokenCache.delete(upstreamId);
  }
  await repo.upstreams.saveState(upstreamId, current => {
    const state = readVertexUpstreamState(current);
    return state.accessToken?.token === rejectedToken
      ? { ...state, accessToken: null }
      : current;
  });
};

const createLease = (
  upstreamId: string,
  entry: VertexAccessTokenEntry,
  freshlyMinted: boolean,
  repo: UpstreamRuntimeRepo,
): VertexAccessTokenLease => ({
  token: entry.token,
  freshlyMinted,
  invalidate: async () => await invalidateVertexAccessToken({
    upstreamId,
    rejectedToken: entry.token,
    repo,
  }),
});

export const acquireVertexAccessToken = async ({
  upstreamId,
  version,
  credentials,
  fetcher,
  repo,
  forceRefresh = false,
  signal,
  detach,
  onPersistError,
}: AcquireVertexAccessTokenArgs): Promise<VertexAccessTokenLease> => {
  if (!forceRefresh) {
    const now = Date.now();
    const cached = inProcessTokenCache.get(upstreamId);
    if (
      cached?.version === version
      && isAccessTokenFresh(cached.entry)
      && now - cached.cachedAt < IN_PROCESS_TTL_MS
    ) {
      return createLease(upstreamId, cached.entry, false, repo);
    }
  }

  const ensured = await oauthFlights.runSingleFlight<EnsuredVertexAccessToken>({
    key: JSON.stringify([upstreamId, version, forceRefresh]),
    ...(signal === undefined ? {} : { signal }),
    ...(detach === undefined ? {} : { detach }),
    execute: async flightSignal => {
      if (!forceRefresh) {
        const fresh = await repo.upstreams.getById(upstreamId);
        if (!fresh) throw new Error(`Vertex upstream ${upstreamId} disappeared mid-token-refresh`);
        const persisted = readVertexUpstreamState(fresh.state).accessToken;
        if (fresh.version === version && persisted !== null && isAccessTokenFresh(persisted)) {
          inProcessTokenCache.set(upstreamId, { entry: persisted, cachedAt: Date.now(), version });
          return { entry: persisted, freshlyMinted: false };
        }
      }

      const entry = await mintAccessToken(credentials, fetcher, flightSignal);
      inProcessTokenCache.set(upstreamId, { entry, cachedAt: Date.now(), version });
      // Best-effort persistence: the live request can proceed with the minted
      // token even if storage fails, costing only a re-mint once the in-process
      // memo expires or on a cold isolate.
      try {
        await repo.upstreams.saveState(upstreamId, (current, currentVersion) => (
          currentVersion === version
            ? ({ ...readVertexUpstreamState(current), accessToken: entry } satisfies VertexUpstreamState)
            : current
        ));
      } catch (error) {
        if (onPersistError !== undefined) {
          onPersistError(error);
        } else {
          console.warn(`Failed to persist Vertex access token for ${upstreamId}:`, error);
        }
      }
      return { entry, freshlyMinted: true };
    },
  });

  return createLease(upstreamId, ensured.entry, ensured.freshlyMinted, repo);
};
