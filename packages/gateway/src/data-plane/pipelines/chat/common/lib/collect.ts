import type { GatewayServices } from '../../../common/services.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import type { ManagedStream, ProducerScope } from '@floway-dev/pipeline';
import { eventFrame } from '@floway-dev/protocols/common';
import type { ProtocolError, ProtocolResult, ProtocolStreamError } from '@floway-dev/upstream';

export const MAX_CHAT_COLLECTION_BYTES = 64 * 1024 * 1024;

export interface ChatCollectionError {
  readonly status: number;
  readonly outcome: ProtocolError;
}

export interface ChatCollector<Event, Output> {
  accept(event: Event): ChatCollectionError | void;
  finish(): ProtocolResult<Output> | ChatCollectionError;
}

export interface CollectChatStreamOptions {
  readonly recordClientFrames?: boolean;
}

const utf8 = new TextEncoder();

export const collectChatStream = async <Event, Output extends object>(
  name: string,
  http: HttpResponseFact | null,
  stream: ManagedStream<Event, ProtocolStreamError>,
  scope: Pick<ProducerScope<GatewayServices>, 'read' | 'signal' | 'services'>,
  collector: ChatCollector<NoInfer<Event>, Output>,
  streamError: (error: ProtocolStreamError, aborted: boolean) => ChatCollectionError | ProtocolResult<Output>,
  options?: CollectChatStreamOptions,
): Promise<{ readonly http: HttpResponseFact | null; readonly outcome: ProtocolResult<Output> | ProtocolError }> => {
  const recordClientFrames = options?.recordClientFrames ?? true;
  const failure = ({ status, outcome }: ChatCollectionError) => ({
    http: http?.status === status
      ? http
      : { status, statusText: '', headers: http?.headers ?? [], body: null },
    outcome,
  });

  const cursor = scope.read(stream);
  let bytes = 0;

  for await (const item of cursor) {
    if (!item.ok) {
      const resolved = streamError(item.error, scope.signal.aborted);
      if ('outcome' in resolved) {
        if (!scope.signal.aborted && recordClientFrames) {
          scope.services.dump?.clientFrame(eventFrame(resolved.outcome.error));
        }
        return failure(resolved);
      }
      bytes += utf8.encode(JSON.stringify(resolved.result)).byteLength;
      if (bytes > MAX_CHAT_COLLECTION_BYTES) {
        throw new RangeError(`${name} response exceeds the ${MAX_CHAT_COLLECTION_BYTES}-byte collection limit`);
      }
      return { http, outcome: resolved };
    }

    bytes += utf8.encode(JSON.stringify(item.value)).byteLength;
    if (bytes > MAX_CHAT_COLLECTION_BYTES) {
      cursor.discard();
      throw new RangeError(`${name} response exceeds the ${MAX_CHAT_COLLECTION_BYTES}-byte collection limit`);
    }

    if (recordClientFrames) {
      scope.services.dump?.clientFrame(eventFrame(item.value));
    }
    const error = collector.accept(item.value);
    if (error !== undefined) {
      cursor.discard();
      return failure(error);
    }
  }

  const result = collector.finish();
  return 'outcome' in result ? failure(result) : { http, outcome: result };
};
