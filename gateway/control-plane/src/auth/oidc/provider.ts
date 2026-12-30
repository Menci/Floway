import * as oauth from 'oauth4webapi';

import { emailSchema } from '../../schemas.ts';
import type { OidcConfig } from './config.ts';
import { SignInFailure, type SignInFailureCode } from './failure.ts';
import type { AuthorizationTransaction } from './transaction.ts';
import { getFetch, type BackgroundScheduler } from '@floway-dev/platform';

const REQUEST_TIMEOUT_MS = 10_000;
const DISCOVERY_TTL_MS = 5 * 60 * 1000;

const nonEmptyClaim = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : null;

const validEmailClaim = (value: unknown): string | null => {
  const parsed = emailSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
};

export interface ProviderAccount {
  readonly issuer: string;
  readonly subject: string;
  readonly preferredUsername: string | null;
  readonly email: string | null;
  readonly idTokenClaims: Record<string, unknown>;
}

// Stops walking the cause chain at SyntaxError because its message quotes the
// raw response body.
const describe = (error: unknown): string => {
  if (error instanceof oauth.AuthorizationResponseError || error instanceof oauth.ResponseBodyError) {
    return `${error.message} ${JSON.stringify({ error: error.error, error_description: error.error_description })}`;
  }
  const messages: string[] = [];
  for (let current = error; current instanceof Error && !(current instanceof SyntaxError); current = current.cause) {
    // A connection refused on every address has a code and no message.
    messages.push(current.message || ('code' in current ? String(current.code) : current.name));
  }
  return messages.join(': ');
};

const providerFailure = (code: SignInFailureCode, error: unknown): SignInFailure =>
  error instanceof SignInFailure ? error : new SignInFailure(code, describe(error), { cause: error });

// Every request to the provider passes through here, so being unreachable is
// told apart from answering wrongly in one place.
const providerFetch = async (
  url: string,
  { body, ...init }: oauth.CustomFetchOptions<string, URLSearchParams | undefined>,
): Promise<Response> => {
  let response: Response;
  try {
    response = await getFetch()(url, { ...init, body: body ?? null });
  } catch (error) {
    throw new SignInFailure('provider_unavailable', `request to ${new URL(url).origin} failed: ${describe(error)}`, { cause: error });
  }
  if (response.status >= 500) {
    await response.body?.cancel();
    throw new SignInFailure('provider_unavailable', `${new URL(url).origin} answered ${response.status}`);
  }
  return response;
};

const requestOptions = (issuer: URL) => ({
  signal: () => AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  [oauth.customFetch]: providerFetch,
  // The settings admit an http issuer only on a loopback address.
  [oauth.allowInsecureRequests]: issuer.protocol === 'http:',
});

type ValidatedAuthorizationServer = oauth.AuthorizationServer & {
  readonly authorization_endpoint: string;
  readonly token_endpoint: string;
  readonly jwks_uri: string;
};

const isAllowedEndpointProtocol = (url: URL, issuer: URL): boolean =>
  url.protocol === 'https:' || (url.protocol === 'http:' && issuer.protocol === 'http:');

export const fetchProviderMetadata = async (issuer: URL): Promise<ValidatedAuthorizationServer> => {
  let server: oauth.AuthorizationServer;
  try {
    server = await oauth.processDiscoveryResponse(issuer, await oauth.discoveryRequest(issuer, requestOptions(issuer)));
  } catch (error) {
    throw providerFailure('misconfigured', error);
  }
  for (const endpoint of ['authorization_endpoint', 'token_endpoint', 'jwks_uri'] as const) {
    const raw: unknown = server[endpoint];
    if (raw === undefined) throw new SignInFailure('misconfigured', `the provider's metadata names no ${endpoint}`);
    if (typeof raw !== 'string' || !URL.canParse(raw) || !isAllowedEndpointProtocol(new URL(raw), issuer)) {
      throw new SignInFailure('misconfigured', `the provider's metadata has an invalid ${endpoint}`);
    }
  }
  // These sign with the client secret, or not at all, so the provider publishes
  // nothing to verify an ID token against.
  // https://openid.net/specs/openid-connect-core-1_0.html#IDTokenValidation
  const algorithms: unknown = server.id_token_signing_alg_values_supported;
  if (algorithms !== undefined) {
    if (!Array.isArray(algorithms) || algorithms.length === 0 || !algorithms.every((algorithm): algorithm is string => typeof algorithm === 'string')) {
      throw new SignInFailure('misconfigured', "the provider's metadata has an invalid id_token_signing_alg_values_supported");
    }
    if (algorithms.every(algorithm => algorithm.startsWith('HS') || algorithm === 'none')) {
      throw new SignInFailure('misconfigured', `the provider signs ID tokens only with ${algorithms.join(', ')}; choose an RSA or EC signing key for this client`);
    }
  }
  return server as ValidatedAuthorizationServer;
};

// oauth4webapi caches a provider's signing keys in a WeakMap keyed by this
// AuthorizationServer object, so reusing the same instance avoids extra JWKS
// fetches. On a key miss it refetches JWKS once the cached set is 60s old, so
// sign-in failures leave this cache entry intact.
// https://github.com/panva/oauth4webapi/blob/v3.8.9/src/index.ts#L3273
let discovered: { readonly issuer: string; readonly server: ValidatedAuthorizationServer; readonly expiresAt: number } | null = null;

const inFlightDiscoveries = new Map<string, Promise<ValidatedAuthorizationServer>>();

const discover = async (config: OidcConfig, schedule: BackgroundScheduler): Promise<ValidatedAuthorizationServer> => {
  const issuer = config.issuer.href;
  if (discovered?.issuer === issuer && Date.now() < discovered.expiresAt) return discovered.server;
  let flight = inFlightDiscoveries.get(issuer);
  if (flight === undefined) {
    const started = (async () => {
      const server = await fetchProviderMetadata(config.issuer);
      discovered = { issuer, server, expiresAt: Date.now() + DISCOVERY_TTL_MS };
      return server;
    })();
    flight = started.finally(() => {
      if (inFlightDiscoveries.get(issuer) === flight) inFlightDiscoveries.delete(issuer);
    });
    inFlightDiscoveries.set(issuer, flight);
    schedule(flight.then(() => {}, () => {}));
  }
  return await flight;
};

export const beginAuthorization = async (
  config: OidcConfig,
  schedule: BackgroundScheduler,
): Promise<{ url: string; transaction: AuthorizationTransaction }> => {
  const server = await discover(config, schedule);
  const transaction: AuthorizationTransaction = {
    state: oauth.generateRandomState(),
    nonce: oauth.generateRandomNonce(),
    codeVerifier: oauth.generateRandomCodeVerifier(),
  };
  const url = new URL(server.authorization_endpoint);
  const parameters = {
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    response_type: 'code',
    scope: config.scopes,
    state: transaction.state,
    nonce: transaction.nonce,
    code_challenge: await oauth.calculatePKCECodeChallenge(transaction.codeVerifier),
    code_challenge_method: 'S256',
  };
  for (const [name, value] of Object.entries(parameters)) url.searchParams.set(name, value);
  return { url: url.href, transaction };
};

// https://www.rfc-editor.org/rfc/rfc6749#section-4.1.2.1
const callbackFailureCode = (error: unknown): SignInFailureCode => {
  if (!(error instanceof oauth.AuthorizationResponseError)) return 'rejected';
  switch (error.error) {
  case 'access_denied': return 'cancelled';
  case 'server_error':
  case 'temporarily_unavailable': return 'provider_unavailable';
  default: return 'misconfigured';
  }
};

// https://www.rfc-editor.org/rfc/rfc6749#section-5.2
const tokenFailureCode = (error: unknown): SignInFailureCode => {
  // A provider answers 401 with a challenge when it refuses the client itself.
  if (error instanceof oauth.WWWAuthenticateChallengeError) return 'misconfigured';
  if (!(error instanceof oauth.ResponseBodyError)) return 'rejected';
  return error.error === 'invalid_grant' ? 'expired' : 'misconfigured';
};

export const completeAuthorization = async (
  config: OidcConfig,
  callback: URLSearchParams,
  transaction: AuthorizationTransaction,
  schedule: BackgroundScheduler,
): Promise<ProviderAccount> => {
  const server = await discover(config, schedule);
  const client: oauth.Client = { client_id: config.clientId };
  // client_secret_basic is the default a provider supports when it lists none.
  // https://openid.net/specs/openid-connect-discovery-1_0.html#ProviderMetadata
  const clientAuthentication = server.token_endpoint_auth_methods_supported?.includes('client_secret_post')
    ? oauth.ClientSecretPost(config.clientSecret)
    : oauth.ClientSecretBasic(config.clientSecret);

  let parameters: URLSearchParams;
  try {
    parameters = oauth.validateAuthResponse(server, client, callback, transaction.state);
  } catch (error) {
    throw providerFailure(callbackFailureCode(error), error);
  }

  let claims: oauth.IDToken;
  try {
    const response = await oauth.authorizationCodeGrantRequest(
      server, client, clientAuthentication, parameters, config.redirectUri, transaction.codeVerifier, requestOptions(config.issuer),
    );
    const tokens = await oauth.processAuthorizationCodeResponse(server, client, response, {
      expectedNonce: transaction.nonce,
      requireIdToken: true,
    });
    await oauth.validateApplicationLevelSignature(server, response, requestOptions(config.issuer));
    claims = oauth.getValidatedIdTokenClaims(tokens)!;
  } catch (error) {
    throw providerFailure(tokenFailureCode(error), error);
  }
  if (claims.sub === '') throw new SignInFailure('rejected', 'the ID token has an empty subject');
  return {
    issuer: claims.iss,
    subject: claims.sub,
    preferredUsername: nonEmptyClaim(claims.preferred_username) ?? nonEmptyClaim(claims.email),
    email: validEmailClaim(claims.email) ?? validEmailClaim(claims.preferred_username),
    idTokenClaims: claims,
  };
};
