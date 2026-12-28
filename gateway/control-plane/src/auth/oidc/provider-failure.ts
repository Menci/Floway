import * as oauth from 'oauth4webapi';

import { isRecord } from '../../shared/field-validators.ts';
import { SignInFailure, type SignInFailureCode } from './failure.ts';

// Claims that show how the two parties are configured or how their clocks
// differ. The others describe the person or the attempt.
const LOGGED_CLAIMS: ReadonlySet<unknown> = new Set(['iss', 'aud', 'azp', 'exp', 'iat', 'nbf']);

// Copies an error chain without what is attached to it. undici attaches the
// bytes of a response it cannot parse, and oauth4webapi the token response, the
// ID token's claims, or the callback, so logging the originals would log tokens.
// A SyntaxError is left out because its message quotes the text it failed on.
// https://github.com/nodejs/undici/blob/v8.14.1/lib/core/errors.js#L326
const withoutPayloads = (error: Error): Error => {
  const options = error.cause instanceof Error && !(error.cause instanceof SyntaxError) ? { cause: withoutPayloads(error.cause) } : undefined;
  const copy = error instanceof AggregateError
    ? new AggregateError(error.errors.filter(item => item instanceof Error).map(withoutPayloads), error.message, options)
    : new Error(error.message, options);
  copy.name = error.name;
  if (error.stack !== undefined) copy.stack = error.stack;
  return 'code' in error ? Object.assign(copy, { code: error.code }) : copy;
};

const messages = (error: Error): string[] => [
  error.message,
  ...(error instanceof AggregateError ? error.errors.flatMap(messages) : []),
  ...(error.cause instanceof Error ? messages(error.cause) : []),
].filter(message => message !== '');

// What the provider said, and the values that did not match.
const details = async (error: Error): Promise<Record<string, unknown>> => {
  if (error instanceof oauth.AuthorizationResponseError) return { error: error.error, error_description: error.error_description };
  if (error instanceof oauth.ResponseBodyError) return { status: error.status, error: error.error, error_description: error.error_description };
  if (error instanceof oauth.WWWAuthenticateChallengeError) {
    // oauth4webapi stops at the challenge, while the reason is in the body.
    // https://www.rfc-editor.org/rfc/rfc6749#section-5.2
    const body: unknown = await error.response.json().catch(() => null);
    return { status: error.status, ...(isRecord(body) ? { error: body.error, error_description: body.error_description } : {}) };
  }
  const { cause } = error;
  if (cause instanceof Response) return { status: cause.status, content_type: cause.headers.get('content-type') };
  if (!isRecord(cause)) return {};
  const { attribute, body, claim, claims, expected, header, now } = cause;
  if (LOGGED_CLAIMS.has(claim) && isRecord(claims)) return { expected, actual: claims[claim as string], now };
  if (attribute === 'issuer' && isRecord(body)) return { expected, actual: body.issuer };
  if (isRecord(header)) return { expected, alg: header.alg, kid: header.kid };
  return {};
};

interface FailureNotes {
  // What was being attempted, where the error itself does not tell.
  readonly context?: string;
  // The values the request carried. A provider may quote them in its answer.
  readonly secrets?: readonly string[];
}

// Turns whatever ended the exchange with the provider into a failure that is
// safe to log.
export const providerFailure = async (
  code: SignInFailureCode,
  error: unknown,
  { context, secrets = [] }: FailureNotes = {},
): Promise<SignInFailure> => {
  if (error instanceof SignInFailure) return error;
  const thrown = error instanceof Error ? error : new Error(`${typeof error} thrown instead of an error`);
  const cause = withoutPayloads(thrown);
  const reason = [...(context === undefined ? [] : [context]), ...messages(cause)].join(': ');
  const found = JSON.stringify(await details(thrown), (_key, value: unknown) =>
    typeof value === 'string' ? secrets.filter(secret => secret !== '').reduce((text, secret) => text.replaceAll(secret, '[redacted]'), value) : value);
  return new SignInFailure(code, found === '{}' ? reason : `${reason} ${found}`, { cause });
};
