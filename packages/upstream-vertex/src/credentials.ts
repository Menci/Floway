import { base64ToBytes, bytesToBase64, type Fetcher, isRecord } from '@floway-dev/upstream';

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
    projectId?: string;
    tokenUri: string;
  };

// Google's OAuth token endpoint, the default for a user credential (which
// names none) and the value every service account key carries.
// https://developers.google.com/identity/protocols/oauth2/web-server#offline
const GOOGLE_TOKEN_URI = 'https://oauth2.googleapis.com/token';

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
  } catch {
    throw new Error(`Malformed ${LABEL}: token_uri must be an https URL`);
  }
  if (url.protocol !== 'https:') throw new Error(`Malformed ${LABEL}: token_uri must be an https URL`);
  return value;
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
    const projectId = optionalString(document, 'project_id');
    return {
      type,
      clientEmail: requiredString(document, 'client_email'),
      privateKey,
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
  const signingInput = `${base64UrlJson({ alg: 'RS256', typ: 'JWT' })}.${base64UrlJson({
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

// Standard OAuth 2.0 token error codes and well-known Google OAuth error codes
// safe to surface in error messages without echoing raw upstream bodies.
// https://datatracker.ietf.org/doc/html/rfc6749#section-5.2
// https://developers.google.com/identity/protocols/oauth2/web-server#handlingresponse
const KNOWN_OAUTH_ERROR_CODES = new Set([
  'access_denied',
  'deleted_client',
  'disabled_client',
  'internal_failure',
  'invalid_client',
  'invalid_grant',
  'invalid_request',
  'invalid_scope',
  'server_error',
  'temporarily_unavailable',
  'unauthorized_client',
  'unsupported_grant_type',
]);

const oauthErrorCodeOf = (rawBody: string): string | undefined => {
  try {
    const parsed: unknown = JSON.parse(rawBody);
    if (!isRecord(parsed) || typeof parsed.error !== 'string') return undefined;
    return KNOWN_OAUTH_ERROR_CODES.has(parsed.error) ? parsed.error : undefined;
  } catch {
    return undefined;
  }
};

export class VertexTokenExchangeError extends Error {
  readonly errorCode: string | undefined;

  constructor(readonly status: number, errorCode?: string) {
    super(
      errorCode !== undefined
        ? `Google OAuth token exchange failed with HTTP ${status} (${errorCode})`
        : `Google OAuth token exchange failed with HTTP ${status}`,
    );
    this.name = 'VertexTokenExchangeError';
    this.errorCode = errorCode;
  }
}

interface CachedToken {
  token: string;
  expiresAt: number;
}

// A token within this much of its expiry is minted again rather than racing
// Google's clock mid-request.
const REFRESH_SKEW_MS = 5 * 60 * 1000;

// Process-local: the access token is derived from the stored credential and
// never persisted, so each isolate mints its own and concurrent requests on
// one isolate share a single exchange.
const cachedTokens = new Map<string, CachedToken>();
const inFlightTokens = new Map<string, Promise<CachedToken>>();

const cacheKey = (credentials: VertexCredentials): string => credentials.type === 'authorized_user'
  ? JSON.stringify([credentials.type, credentials.tokenUri, credentials.clientId, credentials.clientSecret, credentials.refreshToken])
  : JSON.stringify([credentials.type, credentials.tokenUri, credentials.clientEmail, credentials.privateKey]);

const mintAccessToken = async (credentials: VertexCredentials, fetcher: Fetcher): Promise<CachedToken> => {
  const now = Date.now();
  const response = await fetcher(credentials.tokenUri, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: (await tokenRequestBody(credentials, Math.floor(now / 1000))).toString(),
  });
  const text = await response.text();
  if (!response.ok) throw new VertexTokenExchangeError(response.status, oauthErrorCodeOf(text));
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error('Google OAuth token exchange returned a body that is not JSON');
  }
  if (
    !isRecord(payload)
    || typeof payload.access_token !== 'string'
    || payload.access_token === ''
    || typeof payload.expires_in !== 'number'
    || !Number.isFinite(payload.expires_in)
    || payload.expires_in <= 0
  ) {
    throw new Error('Google OAuth token exchange returned no access_token and expires_in');
  }
  return { token: payload.access_token, expiresAt: now + payload.expires_in * 1000 };
};

export const vertexAccessToken = async (credentials: VertexCredentials, fetcher: Fetcher): Promise<string> => {
  const key = cacheKey(credentials);
  const cached = cachedTokens.get(key);
  if (cached && cached.expiresAt > Date.now() + REFRESH_SKEW_MS) return cached.token;

  let pending = inFlightTokens.get(key);
  if (!pending) {
    pending = (async () => {
      try {
        const minted = await mintAccessToken(credentials, fetcher);
        cachedTokens.set(key, minted);
        return minted;
      } finally {
        if (inFlightTokens.get(key) === pending) inFlightTokens.delete(key);
      }
    })();
    inFlightTokens.set(key, pending);
  }
  return (await pending).token;
};

// Vertex answers 401 for a token it no longer honours (a revoked grant, a
// rotated key), so the cached copy is dropped and the next request mints anew.
// Matching the rejected token prevents a slow 401 from evicting a newer token.
export const forgetVertexAccessToken = (credentials: VertexCredentials, rejectedToken?: string): void => {
  const key = cacheKey(credentials);
  if (rejectedToken === undefined || cachedTokens.get(key)?.token === rejectedToken) {
    cachedTokens.delete(key);
  }
};
