import { legacyRedirectTarget } from '../routes/legacy-redirects';
import { parseReturnTo, RETURN_TO_PARAM, signInPath } from '@floway-dev/gateway-contracts';

export const SIGNED_IN_LANDING = '/dashboard/playground';

const isDefaultLanding = (target: string): boolean =>
  target === '/dashboard' || target === '/dashboard/' || target === SIGNED_IN_LANDING;

const captureReturnTo = (pathname: string, search: string, hash: string): string | null => {
  const candidate = legacyRedirectTarget(pathname, hash) ?? `${pathname}${search}${hash}`;
  const target = parseReturnTo(candidate);
  return target !== null && !isDefaultLanding(target) ? target : null;
};

// React Router builds clientLoader's Request without the URL hash. Recover it
// from window.location when loading the current browser address directly so
// hashes (such as legacy `/dashboard/requests/:keyId#<record>`) survive login.
const hashForLoaderRequest = (url: URL): string => {
  if (url.hash !== '') return url.hash;
  if (typeof window === 'undefined') return '';
  return window.location.pathname === url.pathname && window.location.search === url.search
    ? window.location.hash
    : '';
};

export const signInPathForRequest = (request: Request): string => {
  const url = new URL(request.url);
  return signInPath({
    returnTo: captureReturnTo(url.pathname, url.search, hashForLoaderRequest(url)),
  });
};

export const signInPathForLocation = (location: {
  readonly pathname: string;
  readonly search: string;
  readonly hash: string;
}): string =>
  signInPath({
    returnTo: captureReturnTo(location.pathname, location.search, location.hash),
  });

export const readReturnTo = (searchParams: URLSearchParams): string | null => {
  const target = parseReturnTo(searchParams.get(RETURN_TO_PARAM));
  return target !== null && !isDefaultLanding(target) ? target : null;
};

export const resolvePostLoginTarget = (raw: string | null | undefined): string => {
  const target = parseReturnTo(raw);
  if (target === null || target === '/dashboard' || target === '/dashboard/') {
    return SIGNED_IN_LANDING;
  }
  return target;
};

export const readPostLoginTarget = (searchParams: URLSearchParams): string =>
  resolvePostLoginTarget(searchParams.get(RETURN_TO_PARAM));

export const buildSingleSignOnStartUrl = (startUrl: string, returnTo: string | null): string => {
  const safeReturnTo = parseReturnTo(returnTo);
  if (safeReturnTo === null) return startUrl;
  const url = new URL(startUrl);
  url.searchParams.set(RETURN_TO_PARAM, safeReturnTo);
  return url.href;
};
