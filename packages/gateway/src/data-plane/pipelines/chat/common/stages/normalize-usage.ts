import type { ModelCandidate } from '../../../../models/resolution.ts';
import { gatewayOperationFacts } from '../../../common/facts.ts';
import type { NormalizeOpenAIUsageOptions } from '../../../common/lib/usage-normalization.ts';
import { required } from '@floway-dev/pipeline';
import type {
  UpstreamOperation,
  UpstreamOutcome,
  UpstreamResult,
  UpstreamStreamItem,
} from '@floway-dev/upstream';

export interface NormalizeOpenAIUsageStageOptions<Op extends UpstreamOperation> {
  readonly name: string;
  readonly normalizeResult?: (
    value: UpstreamResult<Op>,
    options: NormalizeOpenAIUsageOptions,
  ) => UpstreamResult<Op>;
  readonly normalizeStreamItem?: (
    item: UpstreamStreamItem<Op>,
    options: NormalizeOpenAIUsageOptions,
  ) => readonly UpstreamStreamItem<Op>[];
}

export const createNormalizeOpenAIUsageStage = <Op extends UpstreamOperation>(
  options: NormalizeOpenAIUsageStageOptions<Op>,
) => gatewayOperationFacts<Op>().defineStage({
  name: options.name,
  through: {
    request: {
      needs: {
        candidate: required<ModelCandidate>(),
      },
    },
    response: {
      needs: {
        outcome: required<UpstreamOutcome<Op>>(),
      },
      provides: {
        outcome: required<UpstreamOutcome<Op>>(),
      },
    },
  },
  execute: async (facts, scope) => {
    const back = await scope.next(facts);
    if (back.outcome.kind === 'error') return back;

    const declaredExclusive = facts.candidate.model.enabledFlags.includes('usage-exclusive-cached-tokens');
    const identity = `${facts.candidate.upstream.id}/${facts.candidate.model.id}`;

    if (back.outcome.kind === 'result') {
      if (options.normalizeResult === undefined) return back;
      const normalized = options.normalizeResult(back.outcome.value, {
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

    const normalizeStreamItem = options.normalizeStreamItem;
    if (normalizeStreamItem === undefined) return back;

    const stream = scope.wrapStream(back.outcome.stream, async function* (inner, producer) {
      const cursor = producer.read(inner);
      const warn = (message: string) => producer.log.warn(message);
      try {
        for await (const item of cursor) {
          if (!item.ok) {
            yield item;
            return;
          }
          const normalized = normalizeStreamItem(item.value, {
            declaredExclusive,
            identity,
            warn,
          });
          for (const chunk of normalized) {
            yield { ok: true, value: chunk };
          }
        }
      } finally {
        cursor.discard();
      }
    });

    return {
      ...back,
      outcome: { kind: 'stream', stream },
    };
  },
});
