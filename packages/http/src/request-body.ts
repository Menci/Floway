import type { FetchInit, ReplayableBody } from './types.ts';

export const isReplayableBody = (body: unknown): body is ReplayableBody =>
  typeof body === 'object'
  && body !== null
  && typeof (body as Partial<ReplayableBody>).contentLength === 'number'
  && typeof (body as Partial<ReplayableBody>).open === 'function';

// Lowers a `FetchInit` onto the runtime `fetch` contract by dropping an
// explicit `signal: undefined` (which `RequestInit` rejects under
// `exactOptionalPropertyTypes`) and accepting an explicit native `body`
// override when the caller has lowered a `ReplayableBody`.
export const toRequestInit = (
  { body: initBody, signal, ...init }: FetchInit,
  ...bodyOverride: [body?: BodyInit | null | undefined]
): RequestInit => {
  let resolvedBody: BodyInit | null | undefined;
  if (bodyOverride.length > 0) {
    resolvedBody = bodyOverride[0];
  } else {
    if (isReplayableBody(initBody)) {
      throw new TypeError('ReplayableBody must be lowered to a native BodyInit before calling toRequestInit');
    }
    resolvedBody = initBody;
  }
  return {
    ...init,
    ...(resolvedBody === undefined ? {} : { body: resolvedBody }),
    ...(signal === undefined ? {} : { signal }),
  };
};

export const readReplayableBody = async (body: ReplayableBody): Promise<Uint8Array<ArrayBuffer>> => {
  if (!Number.isSafeInteger(body.contentLength) || body.contentLength < 0) {
    throw new RangeError('Replayable body content length must be a non-negative safe integer');
  }
  const result = new Uint8Array(body.contentLength);
  const reader = body.open().getReader();
  let offset = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!(value instanceof Uint8Array)) {
        throw new TypeError('Replayable body stream yielded a non-Uint8Array chunk');
      }
      if (offset + value.byteLength > body.contentLength) {
        throw new RangeError('Replayable body stream exceeded its declared content length');
      }
      result.set(value, offset);
      offset += value.byteLength;
    }
    if (offset !== body.contentLength) {
      throw new RangeError('Replayable body stream ended before its declared content length');
    }
    return result;
  } catch (error) {
    try {
      await reader.cancel(error);
    } catch {
      // Body reading is the causal failure; cancellation is cleanup and must
      // not replace the error the caller can act on.
    }
    throw error;
  } finally {
    reader.releaseLock();
  }
};
