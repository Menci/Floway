// workerd translates KJ DISCONNECTED errors into a plain Error with
// `message === 'Network connection lost.'` and `retryable: true`, and attaches
// `retryable: true` or `remote: true` to other remote/retryable runtime faults.
// https://github.com/cloudflare/workerd/blob/c889d1dd2322420cb5c58740dc28ab20b6a7f681/src/workerd/jsg/util.c%2B%2B#L330-L353
export const isCloudflareNetworkFailure = (cause: unknown): boolean => {
  if (!(cause instanceof Error) || Object.getPrototypeOf(cause) !== Error.prototype) return false;
  const tagged = cause as Error & { retryable?: unknown; remote?: unknown };
  if (Object.hasOwn(cause, 'retryable') && tagged.retryable === true) return true;
  if (Object.hasOwn(cause, 'remote') && tagged.remote === true) return true;
  return cause.message === 'Network connection lost.';
};

// workerd's Fetcher::fetch surfaces certain network/TLS/redirect faults as
// TypeError alongside plain Error disconnections from jsg/util.c++.
// https://github.com/cloudflare/workerd/blob/c889d1dd2322420cb5c58740dc28ab20b6a7f681/src/workerd/api/http.c%2B%2B#L2052-L2054
export const isCloudflareFetchFailure = (cause: unknown): boolean => {
  if (isCloudflareNetworkFailure(cause)) return true;
  if (cause instanceof TypeError) {
    return cause.message === 'Network connection lost.'
      || cause.message.startsWith('Too many redirects');
  }
  return false;
};

// After cloudflare:sockets connect() succeeds synchronously, socket.opened
// rejects with a plain Error on TCP, DNS, TLS, or CONNECT proxy failures
// (e.g. "connection attempt failed" or "TLS handshake failed").
// https://github.com/cloudflare/workerd/blob/c889d1dd2322420cb5c58740dc28ab20b6a7f681/src/workerd/api/sockets.c%2B%2B#L984-L1045
export const isCloudflareSocketOpenFailure = (cause: unknown): boolean =>
  cause instanceof Error && Object.getPrototypeOf(cause) === Error.prototype;
