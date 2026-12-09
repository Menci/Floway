import {
  carryResources,
  defineStep,
  err,
  isStream,
  ok,
  required,
  transformStream,
  type Result,
  type Stream,
} from '@floway-dev/pipeline';
import {
  UPSTREAM_OPS,
  type UpstreamOperationError,
  type UpstreamProtocolResponse,
  type UpstreamStreamError,
  type UpstreamStreamEvent,
  type UpstreamStreamOp,
} from '@floway-dev/upstream';

export interface StreamCompletenessTracker<TEvent> {
  observe(event: TEvent): void;
  isComplete(): boolean;
}

export interface EnforceStreamCompletenessStageOptions<Op extends UpstreamStreamOp> {
  readonly name?: string;
  readonly missingTerminalMessage: string;
  readonly createTracker: () => StreamCompletenessTracker<UpstreamStreamEvent<Op>>;
}

// Mounted inside egress below metering for protocols whose completion is
// signalled by in-stream terminal or wire-error events (Anthropic Messages,
// Gemini GenerateContent, OpenAI Responses).
export const createEnforceStreamCompletenessStage = <Op extends UpstreamStreamOp>(
  op: Op,
  options: EnforceStreamCompletenessStageOptions<Op>,
) => {
  const stageName = options.name ?? `gateway:${UPSTREAM_OPS[op].slug}:enforce-stream-completeness`;

  return defineStep({
    name: stageName,
    response: {
      needs: {
        response: required<Result<UpstreamProtocolResponse<Op>, UpstreamOperationError<Op>>>(),
      },
      provides: {
        response: required<Result<UpstreamProtocolResponse<Op>, UpstreamOperationError<Op>>>(),
      },
    },
    execute: async (req, scope) => {
      const res = await scope.next(req);
      if (!res.response.ok || !isStream(res.response.value)) return res;

      const stream = res.response.value as Stream<UpstreamStreamEvent<Op>, UpstreamStreamError>;
      const wrappedStream = transformStream(scope, stream, (reader, producer) => (async function* () {
        const tracker = options.createTracker();
        try {
          for await (const item of reader) {
            if (!item.ok) {
              yield item;
              return;
            }
            tracker.observe(item.value);
            yield item;
          }
          if (!tracker.isComplete()) {
            if (producer.signal.aborted) {
              const abortedErr: UpstreamStreamError = producer.signal.reason === undefined
                ? { kind: 'aborted' }
                : { kind: 'aborted', reason: producer.signal.reason };
              yield err(abortedErr);
              return;
            }
            const incompleteErr: UpstreamStreamError = {
              kind: 'incomplete',
              message: options.missingTerminalMessage,
            };
            yield err(incompleteErr);
          }
        } finally {
          reader.discard();
        }
      })());

      return {
        ...res,
        response: carryResources(ok(wrappedStream as UpstreamProtocolResponse<Op>), wrappedStream),
      };
    },
  });
};
