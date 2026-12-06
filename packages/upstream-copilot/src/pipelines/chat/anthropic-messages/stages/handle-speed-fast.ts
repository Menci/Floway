import { defineCopilotOpSpace } from '../../../dispatch.ts';
import { ok, required, transformStream } from '@floway-dev/pipeline';
import { streamOutcome } from '@floway-dev/upstream';

/**
 * Anthropic Fast Mode is a per-request opt-in carried by `speed: "fast"` on
 * the Anthropic Messages request and echoed back as `usage.speed: "fast"`. Copilot
 * does not speak Fast Mode on the wire — the upstream resolves the tier via
 * the `-fast` raw model id picked by `model-selection.ts` and never echoes
 * `usage.speed`. This stage bridges the two contracts at the Copilot boundary:
 *
 *   - Strip `speed: 'fast' | 'standard'` from the outbound payload. The
 *     value was already consumed during variant selection and Fast Mode
 *     pre-validation, so passing it through to Copilot would just trigger an
 *     unknown-field 400 from a strict upstream.
 *   - Leave any other `speed` value untouched. Unknown values mean the
 *     caller is wrong; let Copilot surface the same invalid_request_error
 *     Anthropic itself would, rather than the gateway lying about which
 *     field the upstream rejected.
 *   - When the caller asked for Fast Mode, stamp `usage.speed = 'fast'`
 *     onto the initial `message_start` frame on the way out
 *     so downstream sees the marker the billing path (`speed` → tier='fast'
 *     → the `serviceTier: 'fast'` pricing entry) and Anthropic-compatible clients expect.
 *
 * References:
 * - https://docs.claude.com/en/build-with-claude/fast-mode
 * - https://docs.claude.com/en/api/service-tiers
 */

const space = defineCopilotOpSpace<'anthropicMessages'>();

export const handleSpeedFastStage = space.defineStage({
  name: 'copilot:anthropic-messages:handle-speed-fast',
  needs: { payload: required },
  through: {
    request: {
      provides: { payload: required },
    },
    response: {
      needs: { outcome: required },
      provides: { outcome: required },
    },
  },
  execute: async (facts, scope) => {
    const speed = facts.payload.body.speed;
    const stampFast = speed === 'fast';

    let nextFacts = facts;
    if (speed === 'fast' || speed === 'standard') {
      const { speed: _stripped, ...body } = facts.payload.body;
      nextFacts = { ...facts, payload: { ...facts.payload, body } };
    }

    const answer = await scope.next(nextFacts);
    if (!stampFast || answer.outcome.kind !== 'stream') return answer;

    const stream = transformStream(scope, answer.outcome.stream, reader => (async function* () {
      try {
        for await (const item of reader) {
          if (!item.ok) {
            yield item;
            return;
          }
          const event = item.value;
          if (event.type === 'message_start') {
            yield ok({
              ...event,
              message: {
                ...event.message,
                usage: { ...event.message.usage, speed: 'fast' },
              },
            });
            continue;
          }
          yield item;
        }
      } finally {
        reader.discard();
      }
    })());

    return {
      ...answer,
      outcome: streamOutcome(stream),
    };
  },
});
