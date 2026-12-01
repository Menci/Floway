import { copilotFactsFor } from '../../../common/facts.ts';
import { required } from '@floway-dev/pipeline';
import type { UpstreamOutcome, UpstreamPayload } from '@floway-dev/upstream';

/**
 * Bridge Anthropic Fast Mode (`speed: 'fast'`) at the Copilot boundary:
 * strip `'fast' | 'standard'` outbound (leaving unknown values for upstream
 * validation) and stamp `usage.speed = 'fast'` onto outbound `message_start`
 * events when Fast Mode was requested.
 *
 * References:
 * - https://docs.claude.com/en/build-with-claude/fast-mode
 * - https://docs.claude.com/en/api/service-tiers
 */
const space = copilotFactsFor<'anthropicMessages'>();

export const handleSpeedFast = space.defineStage({
  name: 'copilot.anthropicMessages.handleSpeedFast',
  through: {
    request: {
      needs: { payload: required<UpstreamPayload<'anthropicMessages'>>() },
      provides: { payload: required<UpstreamPayload<'anthropicMessages'>>() },
      consumes: [],
    },
    response: {
      needs: { outcome: required<UpstreamOutcome<'anthropicMessages'>>() },
      provides: { outcome: required<UpstreamOutcome<'anthropicMessages'>>() },
      consumes: [],
    },
  },
  async execute(facts, scope) {
    const { speed, ...rest } = facts.payload;
    const isFast = speed === 'fast';
    const nextFacts = speed === 'fast' || speed === 'standard' ? { ...facts, payload: rest } : facts;
    const back = await scope.next(nextFacts);
    const { outcome } = back;
    if (!isFast || outcome.kind !== 'stream') return back;

    const stream = scope.wrapStream(outcome.stream, async function* (source, producer) {
      for await (const item of producer.read(source)) {
        if (!item.ok) {
          yield item;
          return;
        }
        if (item.value.type !== 'message_start') {
          yield item;
          continue;
        }
        const { message } = item.value;
        yield {
          ok: true,
          value: { ...item.value, message: { ...message, usage: { ...message.usage, speed: 'fast' as const } } },
        };
      }
    });
    return { ...back, outcome: { kind: 'stream', stream } };
  },
});
