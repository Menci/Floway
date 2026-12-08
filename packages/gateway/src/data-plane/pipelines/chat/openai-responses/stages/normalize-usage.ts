import { gatewayCoreSpaces } from '../../../common/space.ts';
import { rewriteOpenAIResponsesInboundUsageEvent } from '../lib/usage.ts';
import { ok, required, transformStream, type Result } from '@floway-dev/pipeline';
import type { OpenAIResponsesStreamEventEx } from '@floway-dev/protocols/openai-responses';
import { hasFlag, type UpstreamStreamError } from '@floway-dev/upstream';

export const normalizeUsageStage = gatewayCoreSpaces.openaiResponses.stage.step({
  name: 'gateway:openai-responses:normalize-usage',
  request: {
    needs: {
      candidate: required,
    },
  },
  response: {
    needs: {
      response: required,
    },
    provides: {
      response: required,
    },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    if (!res.response.ok) return res;

    const declaredExclusive = hasFlag(req.candidate.model, 'usage-exclusive-cached-tokens');
    const identity = `${req.candidate.upstream.id}/${req.candidate.model.id}`;

    const wrappedStream = transformStream(scope, res.response.value, reader =>
      (async function* (): AsyncGenerator<Result<OpenAIResponsesStreamEventEx, UpstreamStreamError>> {
        try {
          for await (const item of reader) {
            if (!item.ok) {
              yield item;
              while (!(await reader.next()).done) {
                // Drain to native EOF so egress metering/performance settle cleanly.
              }
              return;
            }
            const normalized = rewriteOpenAIResponsesInboundUsageEvent(
              item.value,
              declaredExclusive,
              identity,
            );
            yield normalized === item.value ? item : ok(normalized);
          }
        } finally {
          reader.discard();
        }
      })());

    return {
      ...res,
      response: ok(wrappedStream),
    };
  },
});
