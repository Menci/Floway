import { HttpTransportError, isAbortError, isFailoverTransportError } from '@floway-dev/http';
import { ProxyDialError } from '@floway-dev/proxy';

// Only rejections from the network call itself are eligible for upstream failover.
export const runUpstreamTransport = async (run: () => Promise<Response>): Promise<Response> => {
  try {
    return await run();
  } catch (error) {
    if (isAbortError(error) || error instanceof ProxyDialError || isFailoverTransportError(error)) {
      throw error;
    }
    throw new HttpTransportError(error);
  }
};
