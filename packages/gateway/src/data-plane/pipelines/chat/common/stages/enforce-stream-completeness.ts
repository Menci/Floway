import {
  createStream,
  defineStep,
  err,
  isStream,
  required,
  type Stream,
} from '@floway-dev/pipeline';
import {
  operationOk,
  PROTOCOL_OPS,
  type OperationStreamError,
  type ProtocolOperationResult,
  type ProtocolResponse,
  type ProtocolStreamEvent,
  type ProtocolStreamOp,
} from '@floway-dev/upstream';

export interface StreamCompletenessTracker<TEvent> {
  observe(event: TEvent): void;
  isComplete(): boolean;
}

// Mounted inside target below metering for protocols whose completion is
// signalled by in-stream terminal or wire-error events (Anthropic Messages,
// Gemini GenerateContent, OpenAI Responses).
export const createEnforceStreamCompletenessStage = <Op extends ProtocolStreamOp>(
  op: Op,
  options: {
    readonly name?: string;
    readonly missingTerminalMessage: string;
    readonly createTracker: () => StreamCompletenessTracker<ProtocolStreamEvent<Op>>;
  },
) => {
  const stageName = options.name ?? `gateway:${PROTOCOL_OPS[op].slug}:enforce-stream-completeness`;

  return defineStep({
    name: stageName,
    response: {
      needs: {
        response: required<ProtocolOperationResult<Op>>(),
      },
      provides: {
        response: required<ProtocolOperationResult<Op>>(),
      },
    },
    execute: async (req, scope) => {
      const res = await scope.next(req);
      if (!res.response.ok) return res;
      const { head, body } = res.response.value;
      if (!isStream(body)) return res;

      const stream = body as Stream<ProtocolStreamEvent<Op>, OperationStreamError>;
      const wrappedStream = createStream(scope, producer => (async function* () {
        const reader = producer.open(stream);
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
              const abortedErr: OperationStreamError = producer.signal.reason === undefined
                ? { kind: 'aborted' }
                : { kind: 'aborted', reason: producer.signal.reason };
              yield err(abortedErr);
              return;
            }
            const incompleteErr: OperationStreamError = {
              kind: 'incomplete',
              message: options.missingTerminalMessage,
            };
            yield err(incompleteErr);
          }
        } finally {
          reader.discard();
        }
      })(), { moveResources: [stream] });

      return {
        ...res,
        response: operationOk(head, wrappedStream as ProtocolResponse<Op>),
      };
    },
  });
};
