import { gatewayCoreSpaces } from '../../../common/space.ts';
import { rewriteOpenAIResponsesInboundUsageEvent } from '../lib/usage.ts';
import { ok, required, transformStream, type Result } from '@floway-dev/pipeline';
import type { OpenAIResponsesStreamEventEx } from '@floway-dev/protocols/openai-responses';
import { hasFlag, upstreamOk, type UpstreamStreamError } from '@floway-dev/upstream';

export const normalizeUsageStage = gatewayCoreSpaces.openaiResponses.stage.step({
  name: 'gateway:openai-responses:normalize-usage',
  request: {
    needs: {
      upstream: required,
      model: required,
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

    const declaredExclusive = hasFlag(req.model, 'usage-exclusive-cached-tokens');
    const identity = `${req.upstream.id}/${req.model.id}`;
    const { head, value: stream, usageModelKey } = res.response.value;

    const wrappedStream = transformStream(scope, stream, (reader, producer) =>
      (async function* (): AsyncGenerator<Result<OpenAIResponsesStreamEventEx, UpstreamStreamError>> {
        try {
          for await (const item of reader) {
            if (producer.disposeSignal.aborted) return;
            if (!item.ok) {
              yield item;
              while (!producer.disposeSignal.aborted && !(await reader.next()).done) {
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
      response: upstreamOk(head, wrappedStream, usageModelKey),
    };
  },
});
