import type { ModelCandidate } from '../../../../models/resolution.ts';
import { gatewayOperationFacts } from '../../../common/facts.ts';
import {
  normalizeOpenAIChatCompletionsUsageEvent,
  normalizeOpenAIResponsesUsageEvent,
  normalizeOpenAIResponsesUsageObject,
  type NormalizeOpenAIUsageOptions,
} from '../../../common/lib/usage.ts';
import { required } from '@floway-dev/pipeline';
import { isJsonObject } from '@floway-dev/protocols/common';
import type { UpstreamOutcome } from '@floway-dev/upstream';

const normalizeOpenAIResponsesResultUsage = <T extends { readonly usage?: unknown }>(
  value: T,
  options: NormalizeOpenAIUsageOptions,
): T => {
  if (!isJsonObject(value.usage)) return value;
  const nextUsage = normalizeOpenAIResponsesUsageObject(value.usage, options);
  if (nextUsage === value.usage) return value;
  return { ...value, usage: nextUsage };
};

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
    if (back.outcome.kind === 'error') return back;

    const declaredExclusive = facts.candidate.model.enabledFlags.includes('usage-exclusive-cached-tokens');
    const identity = `${facts.candidate.upstream.id}/${facts.candidate.model.id}`;

    if (back.outcome.kind === 'result') {
      const normalized = normalizeOpenAIResponsesResultUsage(back.outcome.value, {
        declaredExclusive,
        identity,
        warn: message => scope.log.warn(message),
      });
      if (normalized === back.outcome.value) return back;
      return {
        ...back,
        outcome: { kind: 'result', value: normalized },
      };
    }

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

export const normalizeOpenAIResponsesCompactUsageStage = gatewayOperationFacts<'openaiResponsesCompact'>().defineStage({
  name: 'normalize-usage:openai-responses-compact',
  through: {
    request: {
      needs: {
        candidate: required<ModelCandidate>(),
      },
    },
    response: {
      needs: {
        outcome: required<UpstreamOutcome<'openaiResponsesCompact'>>(),
      },
      provides: {
        outcome: required<UpstreamOutcome<'openaiResponsesCompact'>>(),
      },
    },
  },
  execute: async (facts, scope) => {
    const back = await scope.next(facts);
    if (back.outcome.kind !== 'result') return back;

    const declaredExclusive = facts.candidate.model.enabledFlags.includes('usage-exclusive-cached-tokens');
    const identity = `${facts.candidate.upstream.id}/${facts.candidate.model.id}`;
    const normalized = normalizeOpenAIResponsesResultUsage(back.outcome.value, {
      declaredExclusive,
      identity,
      warn: message => scope.log.warn(message),
    });
    if (normalized === back.outcome.value) return back;
    return {
      ...back,
      outcome: { kind: 'result', value: normalized },
    };
  },
});
