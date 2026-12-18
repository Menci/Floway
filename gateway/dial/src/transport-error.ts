import {
  findHttpBodySourceError,
  HttpTransportError,
  isFailoverTransportError,
  WebSocketUpgradeRejectedError,
} from '@floway-dev/http';
import { ProxyDialError } from '@floway-dev/proxy';

// Only rejections from the network call itself are eligible for upstream failover.
export const runUpstreamTransport = async <T>(
  run: () => Promise<T>,
  signal?: AbortSignal | null,
): Promise<T> => {
  try {
    return await run();
  } catch (error) {
    const bodySourceError = findHttpBodySourceError(error);
    if (bodySourceError !== null) {
      throw bodySourceError;
    }
    if (
      signal?.aborted
      || error instanceof ProxyDialError
      || error instanceof WebSocketUpgradeRejectedError
      || isFailoverTransportError(error)
    ) {
      throw error;
    }
    throw new HttpTransportError(error);
  }
};
