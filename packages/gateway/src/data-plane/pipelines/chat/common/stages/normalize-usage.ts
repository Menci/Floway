import type { ModelCandidate } from '../../../../models/resolution.ts';
import { gatewayOperationFacts } from '../../../common/facts.ts';
import {
  normalizeOpenAIChatCompletionsUsageEvent,
  normalizeOpenAIResponsesUsageEvent,
} from '../../../common/lib/usage.ts';
import { required } from '@floway-dev/pipeline';
import type { UpstreamOutcome } from '@floway-dev/upstream';

export const normalizeOpenAIChatCompletionsUsageStage = gatewayOperationFacts<'openaiChatCompletions'>().defineStage({
  name: 'normalize-usage:openai-chat-completions',
  through: {
    request: {
      needs: {
        candidate: required<ModelCandidate>(),
      },
    },
    response: {
      needs: {
        outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
      },
      provides: {
        outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
      },
    },
  },
  execute: async (facts, scope) => {
    const back = await scope.next(facts);
    if (back.outcome.kind !== 'stream') return back;

    const declaredExclusive = facts.candidate.model.enabledFlags.includes('usage-exclusive-cached-tokens');
    const identity = `${facts.candidate.upstream.id}/${facts.candidate.model.id}`;

    const stream = scope.wrapStream(back.outcome.stream, async function* (inner, producer) {
      const cursor = producer.read(inner);
      const warn = (message: string) => producer.log.warn(message);
      for await (const item of cursor) {
        if (!item.ok) {
          yield item;
          return;
        }
        const normalized = normalizeOpenAIChatCompletionsUsageEvent(item.value, {
          declaredExclusive,
          identity,
          warn,
        });
        for (const chunk of normalized) {
          yield { ok: true, value: chunk };
        }
      }
    });

    return {
      ...back,
      outcome: { kind: 'stream', stream },
    };
  },
});

export const normalizeOpenAIResponsesUsageStage = gatewayOperationFacts<'openaiResponses'>().defineStage({
  name: 'normalize-usage:openai-responses',
  through: {
    request: {
      needs: {
        candidate: required<ModelCandidate>(),
      },
    },
    response: {
      needs: {
        outcome: required<UpstreamOutcome<'openaiResponses'>>(),
      },
      provides: {
        outcome: required<UpstreamOutcome<'openaiResponses'>>(),
      },
    },
  },
  execute: async (facts, scope) => {
    const back = await scope.next(facts);
    if (back.outcome.kind !== 'stream') return back;

    const declaredExclusive = facts.candidate.model.enabledFlags.includes('usage-exclusive-cached-tokens');
    const identity = `${facts.candidate.upstream.id}/${facts.candidate.model.id}`;

    const stream = scope.wrapStream(back.outcome.stream, async function* (inner, producer) {
      const cursor = producer.read(inner);
      const warn = (message: string) => producer.log.warn(message);
      for await (const item of cursor) {
        if (!item.ok) {
          yield item;
          return;
        }
        yield {
          ok: true,
          value: normalizeOpenAIResponsesUsageEvent(item.value, {
            declaredExclusive,
            identity,
            warn,
          }),
        };
      }
    });

    return {
      ...back,
      outcome: { kind: 'stream', stream },
    };
  },
});
