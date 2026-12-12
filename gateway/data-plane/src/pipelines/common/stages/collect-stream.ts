import {
  isAbortedOperationStreamError,
  operationStreamErrorToError,
} from '../lib/errors.ts';
import type {
  GatewayServices,
  InboundProtocolResponse,
} from '../space.ts';
import {
  defineStep,
  err,
  required,
  service,
  type Err,
  type Ok,
  type Result,
  type Scope,
  type StageScope,
  type Stream,
} from '@floway-dev/pipeline';
import {
  operationOk,
  type HttpResponseHead,
  type OperationError,
  type OperationOk,
  type OperationStreamError,
  type ProtocolOp,
  type ProtocolOperationResult,
  type ProtocolResponse,
  type ProtocolStreamEvent,
} from '@floway-dev/upstream';

export interface StreamCollector<TEvent, TResult, TError = OperationError<unknown>> {
  push(event: TEvent): void;
  finish(): Result<TResult, TError>;
}

// Reads a Stream incrementally into a protocol collector and lets live stream
// panics propagate directly as stage panics. Target metering settles
// synchronously before terminal `Err` is yielded, so no post-error drain loop
// is required.
export const collectStream = async <TEvent, TResult, TError = OperationError<unknown>>(
  scope: Pick<Scope, 'open'>,
  stream: Stream<TEvent, OperationStreamError>,
  collector: StreamCollector<TEvent, TResult, TError>,
  onStreamError: (error: OperationStreamError) => TError,
): Promise<Ok<TResult> | Err<TError>> => {
  const reader = scope.open(stream);
  try {
    for await (const item of reader) {
      if (!item.ok) {
        reader.discard();
        return err(onStreamError(item.error));
      }
      collector.push(item.value);
    }
    return collector.finish();
  } catch (error) {
    reader.discard();
    throw error;
  }
};

export const collectOperationStreamResponse = async <TEvent, TCollected>(
  scope: StageScope<GatewayServices>,
  response: Result<OperationOk<Stream<TEvent, OperationStreamError>>, OperationError<unknown>>,
  options: {
    readonly createCollector: (
      head: HttpResponseHead,
      dump: GatewayServices['dump'],
    ) => StreamCollector<TEvent, TCollected, OperationError<unknown>>;
    readonly renderStreamError: (cause: Error) => Err<OperationError<unknown>>;
    readonly mapValue?: (value: TCollected, services: GatewayServices) => unknown;
  },
): Promise<InboundProtocolResponse> => {
  if (!response.ok) return response;

  const { head, body } = response.value;
  const collected = await collectStream<TEvent, TCollected, OperationError<unknown>>(
    scope,
    body,
    options.createCollector(head, scope.services.dump),
    (streamError): OperationError<unknown> => {
      if (isAbortedOperationStreamError(streamError) || scope.signal.aborted) {
        return { kind: 'aborted' };
      }
      const cause = operationStreamErrorToError(streamError);
      scope.services.dump?.failed(cause);
      return options.renderStreamError(cause).error;
    },
  );
  if (!collected.ok) return collected;

  const value = options.mapValue !== undefined
    ? options.mapValue(collected.value, scope.services)
    : collected.value;
  return operationOk(head, value);
};

type StreamOnlyOp = {
  [Op in ProtocolOp]: ProtocolResponse<Op> extends Stream<any, OperationStreamError> ? Op : never;
}[ProtocolOp];

// Standalone stage for stream-only protocol pipelines that collects the event
// stream into a scalar response whenever the inbound client sets `stream: false`,
// passing streaming responses straight through on `'inbound.response'`.
export const createCollectStreamStage = <Op extends StreamOnlyOp, TCollected>(
  _op: Op,
  options: {
    readonly name: string;
    readonly createCollector: (
      head: HttpResponseHead,
      dump: GatewayServices['dump'],
    ) => StreamCollector<ProtocolStreamEvent<Op>, TCollected, OperationError<unknown>>;
    readonly renderStreamError: (cause: Error) => Err<OperationError<unknown>>;
  },
) =>
  defineStep({
    name: options.name,
    services: service<GatewayServices>(),
    request: {
      needs: {
        stream: required<boolean>(),
      },
      consumes: ['stream'],
    },
    response: {
      needs: {
        response: required<ProtocolOperationResult<Op>>(),
      },
      consumes: ['response'],
      provides: {
        'inbound.response': required<InboundProtocolResponse>(),
      },
    },
    execute: async (req, scope) => {
      const { stream: wantsStream, ...nextReq } = req;
      const { response, ...rest } = await scope.next(nextReq);
      if (wantsStream || !response.ok) {
        return {
          ...rest,
          'inbound.response': response,
        };
      }

      const collected = await collectOperationStreamResponse<ProtocolStreamEvent<Op>, TCollected>(
        scope,
        response as Result<OperationOk<Stream<ProtocolStreamEvent<Op>, OperationStreamError>>, OperationError<unknown>>,
        options,
      );
      return {
        ...rest,
        'inbound.response': collected,
      };
    },
  });
