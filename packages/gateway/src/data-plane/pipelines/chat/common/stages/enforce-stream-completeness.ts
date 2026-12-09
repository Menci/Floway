import type {
  GatewayCoreOpBaseRequest,
  GatewayCoreOpResponse,
  GatewayServices,
} from '../../../common/space.ts';
import {
  defineSpace,
  err,
  isStream,
  required,
  transformStream,
  type Step,
  type Stream,
} from '@floway-dev/pipeline';
import {
  UPSTREAM_OP_SLUG,
  upstreamOk,
  type UpstreamOp,
  type UpstreamProtocolResponse,
  type UpstreamStreamError,
  type UpstreamStreamEvent,
} from '@floway-dev/upstream';

export interface StreamCompletenessTracker<TEvent> {
  observe(event: TEvent): void;
  isComplete(): boolean;
}

export interface EnforceStreamCompletenessStageOptions<Op extends UpstreamOp> {
  readonly name?: string;
  readonly missingTerminalMessage: string;
  readonly createTracker: () => StreamCompletenessTracker<UpstreamStreamEvent<Op>>;
}

// Mounted inside egress below metering for protocols whose completion is
// signalled by in-stream terminal or wire-error events (Anthropic Messages,
// Gemini GenerateContent, OpenAI Responses).
export const createEnforceStreamCompletenessStage = <Op extends UpstreamOp>(
  op: Op,
  options: EnforceStreamCompletenessStageOptions<Op>,
): Step<GatewayCoreOpBaseRequest<Op>, GatewayCoreOpResponse<Op>, GatewayServices> => {
  const space = defineSpace<
    GatewayCoreOpBaseRequest<Op>,
    GatewayCoreOpResponse<Op>,
    GatewayServices
  >();
  const stageName = options.name ?? `gateway:${UPSTREAM_OP_SLUG[op]}:enforce-stream-completeness`;

  return space.stage.step({
    name: stageName,
    response: {
      needs: { response: required },
      provides: { response: required },
    },
    execute: async (req, scope) => {
      const res = await scope.next(req);
      if (!res.response.ok || !isStream(res.response.value.value)) return res;

      const { head, value, usageModelKey } = res.response.value;
      const stream = value as Stream<UpstreamStreamEvent<Op>, UpstreamStreamError>;
      const wrappedStream = transformStream(scope, stream, (reader, producer) => (async function* () {
        const tracker = options.createTracker();
        for await (const item of reader) {
          if (producer.disposeSignal.aborted) return;
          if (!item.ok) {
            yield item;
            return;
          }
          tracker.observe(item.value);
          yield item;
        }
        if (producer.disposeSignal.aborted) return;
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
      })());

      return {
        ...res,
        response: upstreamOk(head, wrappedStream as UpstreamProtocolResponse<Op>, usageModelKey),
      };
    },
  });
};
