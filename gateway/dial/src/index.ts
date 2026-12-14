export {
  createDetachedFetcher,
  createOnDemandFetcherFactory,
  createPerRequestFetcher,
  createValidatedPerRequestFetcher,
  InvalidProxyConfigurationError,
  type SharedProxyCatalog,
} from './per-request.ts';
export {
  PROXY_DIAL_BACKOFF_POLICY,
  proxyDialBackoffDelaySeconds,
} from './proxy-backoff.ts';
export { entryMatchesColo } from './proxy-fallback-list.ts';
