import { readVertexUpstreamState, type VertexAccessTokenEntry, type VertexUpstreamState } from './state.ts';
import { base64ToBytes, bytesToBase64, type Fetcher, isRecord, type UpstreamRuntimeRepo } from '@floway-dev/upstream';

// The two credential documents `application_default_credentials.json` holds
// for a key the gateway can use on its own: the user credential that
// `gcloud auth application-default login` writes, and a service account key.
// Workload identity federation (`external_account`) and impersonation need a
// local token source or a second credential, so they are refused by name.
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

// Vertex AI authorizes the cloud-platform scope.
// https://docs.cloud.google.com/vertex-ai/docs/reference/rest/v1/projects.locations.publishers.models/generateContent#authorization-scopes
const CLOUD_PLATFORM_SCOPE = 'https://www.googleapis.com/auth/cloud-platform';

// A credential outside the default universe addresses other hosts than the
// ones this upstream builds.
// https://cloud.google.com/docs/authentication/application-default-credentials#personal
const DEFAULT_UNIVERSE_DOMAIN = 'googleapis.com';

const PKCS8_PEM = /^-----BEGIN PRIVATE KEY-----([\s\S]+?)-----END PRIVATE KEY-----\s*$/;

const LABEL = 'vertex upstream config: credentials';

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

// The project a credential document names, used when the operator leaves the
// project blank: a service account belongs to one, and a user credential
// carries the quota project gcloud recorded beside it.
export const credentialsProjectId = (credentials: VertexCredentials): string | undefined =>
  credentials.type === 'service_account' ? credentials.projectId : credentials.quotaProjectId;

// A user credential bills API calls to its quota project, which Google reads
// from this header; when the ADC document names none, fall back to the
// configured Vertex project so Google does not reject the call with 403.
// https://cloud.google.com/docs/authentication/rest#set-billing-project
export const credentialsRequestHeaders = (credentials: VertexCredentials, fallbackProjectId?: string): [string, string][] => {
  if (credentials.type !== 'authorized_user') return [];
  const quotaProject = credentials.quotaProjectId ?? fallbackProjectId;
  return quotaProject !== undefined ? [['x-goog-user-project', quotaProject]] : [];
};

const base64Url = (bytes: Uint8Array): string =>
  bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const base64UrlJson = (value: object): string => base64Url(new TextEncoder().encode(JSON.stringify(value)));

// The JWT a service account signs to exchange for an access token: RS256 over
// its PKCS #8 key, issued by the account, for the cloud-platform scope, valid
// for the one hour Google accepts.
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
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(signingInput));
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
  constructor(
    readonly status: number,
    readonly body: string,
    readonly headers: Headers,
  ) {
    super(`Google OAuth token exchange failed with HTTP ${status}: ${body}`);
    this.name = 'VertexTokenExchangeError';
  }
}

export interface EnsuredVertexAccessToken {
  entry: VertexAccessTokenEntry;
  freshlyMinted: boolean;
}

// A token within this much of its expiry is minted again rather than racing
// Google's clock mid-request.
const REFRESH_SKEW_MS = 5 * 60 * 1000;

// Two-level Vertex access token cache: an in-process 60s memo keyed by upstream
// id (and verified against a SHA-256 credential digest so credential edits take
// effect immediately without storing raw secrets as map keys), backed by
// per-upstream `state_json.accessToken` for cross-isolate and restart reuse.
const IN_PROCESS_TTL_MS = 60_000;
const inProcessTokenCache = new Map<string, { entry: VertexAccessTokenEntry; cachedAt: number; credentialDigest: string }>();
const inFlightTokens = new Map<string, Promise<EnsuredVertexAccessToken>>();
const credentialDigests = new WeakMap<VertexCredentials, Promise<string>>();

export const clearInProcessVertexTokenCache = (): void => {
  inProcessTokenCache.clear();
};

const isAccessTokenFresh = (entry: VertexAccessTokenEntry): boolean =>
  entry.token !== '' && entry.expiresAt > Date.now() + REFRESH_SKEW_MS;

const credentialDigestOf = (credentials: VertexCredentials): Promise<string> => {
  let digest = credentialDigests.get(credentials);
  if (!digest) {
    const material = credentials.type === 'authorized_user'
      ? JSON.stringify([credentials.type, credentials.tokenUri, credentials.clientId, credentials.clientSecret, credentials.refreshToken])
      : JSON.stringify([credentials.type, credentials.tokenUri, credentials.clientEmail, credentials.privateKey]);
    digest = crypto.subtle.digest('SHA-256', new TextEncoder().encode(material))
      .then(buffer => bytesToBase64(new Uint8Array(buffer)));
    credentialDigests.set(credentials, digest);
  }
  return digest;
};

const mintAccessToken = async (credentials: VertexCredentials, fetcher: Fetcher): Promise<VertexAccessTokenEntry> => {
  const now = Date.now();
  const response = await fetcher(credentials.tokenUri, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: (await tokenRequestBody(credentials, Math.floor(now / 1000))).toString(),
  });
  const text = await response.text();
  if (!response.ok) throw new VertexTokenExchangeError(response.status, text, new Headers(response.headers));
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

export interface EnsureVertexAccessTokenArgs {
  upstreamId: string;
  credentials: VertexCredentials;
  fetcher: Fetcher;
  repo: UpstreamRuntimeRepo;
}

export const ensureVertexAccessToken = async ({
  upstreamId,
  credentials,
  fetcher,
  repo,
}: EnsureVertexAccessTokenArgs): Promise<EnsuredVertexAccessToken> => {
  const credentialDigest = await credentialDigestOf(credentials);
  const now = Date.now();
  const cached = inProcessTokenCache.get(upstreamId);
  if (
    cached
    && cached.credentialDigest === credentialDigest
    && isAccessTokenFresh(cached.entry)
    && now - cached.cachedAt < IN_PROCESS_TTL_MS
  ) {
    return { entry: cached.entry, freshlyMinted: false };
  }

  const flightKey = `${upstreamId}:${credentialDigest}`;
  let pending = inFlightTokens.get(flightKey);
  if (!pending) {
    pending = (async () => {
      try {
        const fresh = await repo.upstreams.getById(upstreamId);
        if (!fresh) throw new Error(`Vertex upstream ${upstreamId} disappeared mid-token-refresh`);
        const persisted = readVertexUpstreamState(fresh.state).accessToken;
        if (persisted && isAccessTokenFresh(persisted)) {
          inProcessTokenCache.set(upstreamId, { entry: persisted, cachedAt: Date.now(), credentialDigest });
          return { entry: persisted, freshlyMinted: false };
        }

        const entry = await mintAccessToken(credentials, fetcher);
        inProcessTokenCache.set(upstreamId, { entry, cachedAt: Date.now(), credentialDigest });
        // Best-effort persistence: the live request can proceed with the minted
        // token even if storage fails, costing only a re-mint on the next cold
        // isolate.
        try {
          await repo.upstreams.saveState(upstreamId, current => ({
            ...readVertexUpstreamState(current),
            accessToken: entry,
          } satisfies VertexUpstreamState));
        } catch (err) {
          console.warn(`Failed to persist Vertex access token for ${upstreamId}:`, err);
        }
        return { entry, freshlyMinted: true };
      } finally {
        if (inFlightTokens.get(flightKey) === pending) inFlightTokens.delete(flightKey);
      }
    })();
    inFlightTokens.set(flightKey, pending);
  }
  return await pending;
};

export interface InvalidateVertexAccessTokenArgs {
  upstreamId: string;
  rejectedToken: string;
  repo: UpstreamRuntimeRepo;
}

// Drop a token Vertex rejected with 401 from both the isolate memo and
// persisted state. Matching the rejected token prevents a delayed 401 from
// evicting a newer token minted by a concurrent request.
export const invalidateVertexAccessToken = async ({
  upstreamId,
  rejectedToken,
  repo,
}: InvalidateVertexAccessTokenArgs): Promise<void> => {
  if (inProcessTokenCache.get(upstreamId)?.entry.token === rejectedToken) {
    inProcessTokenCache.delete(upstreamId);
  }
  try {
    await repo.upstreams.saveState(upstreamId, current => {
      const state = readVertexUpstreamState(current);
      return state.accessToken?.token === rejectedToken
        ? { ...state, accessToken: null }
        : state;
    });
  } catch (err) {
    console.warn(`Failed to clear Vertex access token for ${upstreamId}:`, err);
  }
};
