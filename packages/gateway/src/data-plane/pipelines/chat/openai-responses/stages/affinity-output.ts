import { chatFactsFor } from '../../common/facts.ts';
import { affinityIdentityForCandidate } from '../../common/lib/affinity/selection.ts';
import { wrapOpenAIResponsesAffinityEgress } from '../lib/affinity/egress.ts';
import { openAIResponsesFailureEvents } from '../lib/stream-error.ts';
import { optional, required } from '@floway-dev/pipeline';
import { eventFrame, isJsonObject, type AliasRules, type ProtocolFrame } from '@floway-dev/protocols/common';
import type { OpenAIResponsesStreamEventEx } from '@floway-dev/protocols/openai-responses';
import type {
  ProtocolStreamError,
  UpstreamModelSnapshot,
  UpstreamOutcome,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

const { defineStage } = chatFactsFor<'openaiResponses'>();

export const openaiResponsesAffinityOutput = defineStage({
  name: 'openaiResponses.affinity-output',
  through: {
    request: {
      needs: {
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        aliasRules: optional<AliasRules>(),
      },
      provides: {},
      consumes: [],
    },
    response: {
      needs: { outcome: required<UpstreamOutcome<'openaiResponses'>>() },
      provides: { outcome: required<UpstreamOutcome<'openaiResponses'>>() },
      consumes: [],
    },
  },
  async execute(facts, scope) {
    const answer = await scope.next(facts);
    if (answer.outcome.kind !== 'stream') return answer;

    const affinity = affinityIdentityForCandidate({
      upstream: facts.upstream,
      model: facts.model,
      ...(facts.aliasRules !== undefined ? { rules: facts.aliasRules } : {}),
    });

    const stream = scope.wrapStream(answer.outcome.stream, async function* (source, producer) {
      const cursor = producer.read(source);
      let sourceState: 'open' | 'done' | 'err' = 'open';
      let failure: ProtocolStreamError | undefined;

      const frames = async function* (): AsyncGenerator<ProtocolFrame<OpenAIResponsesStreamEventEx>> {
        while (true) {
          const item = await cursor.next();
          if (item.done) {
            sourceState = 'done';
            return;
          }
          if (item.value.ok) {
            yield eventFrame(item.value.value);
            continue;
          }
          sourceState = 'err';
          failure = item.value.error;
          const { notification, failed } = openAIResponsesFailureEvents(failure);
          if (notification !== undefined) yield eventFrame(notification);
          if (failed !== undefined && isJsonObject(failed.response) && Array.isArray(failed.response.output)) {
            yield eventFrame(failed);
          }
          return;
        }
      };

      let projected: ReturnType<typeof openAIResponsesFailureEvents> | undefined;
      for await (const frame of wrapOpenAIResponsesAffinityEgress(frames(), {
        affinity,
        codec: producer.services.affinity,
      })) {
        if (frame.type !== 'event') continue;
        if (failure === undefined) {
          yield { ok: true, value: frame.event };
        } else if (frame.event.type === 'error') {
          projected = { ...projected, notification: frame.event };
        } else if (frame.event.type === 'response.failed') {
          projected = { ...projected, failed: frame.event };
        }
      }

      if (failure !== undefined) {
        const error = failure.kind === 'protocol' && projected !== undefined
          ? { ...failure, event: { ...failure.event, ...projected } }
          : failure;
        yield { ok: false, error };
        return;
      }

      if (sourceState === 'open') {
        cursor.discard();
      }
    });

    return { ...answer, outcome: { kind: 'stream', stream } };
  },
});
