import { gatewayCoreSpaces } from '../../../common/index.ts';
import { applyRulesToOpenAIChatCompletions } from '../../common/index.ts';
import {
  applyOpenAIChatRoleCompatibility,
  normalizeVendorDeepSeekOutbound,
  normalizeVendorMistralOutbound,
  normalizeVendorQwenOutbound,
  rewriteDeepSeekInboundDeltas,
} from '../lib/shape.ts';
import {
  ok,
  optional,
  required,
  transformStream,
  type Result,
} from '@floway-dev/pipeline';
import {
  isOpenAIChatCompletionsErrorEvent,
  type OpenAIChatCompletionsStreamEventEx,
} from '@floway-dev/protocols/openai-chat-completions';
import {
  hasFlag,
  upstreamOk,
  type UpstreamStreamError,
} from '@floway-dev/upstream';

export const shapeOpenAIChatCompletionsEgressStage = gatewayCoreSpaces.openaiChatCompletions.stage.step({
  name: 'gateway:openai-chat-completions:shape-egress',
  request: {
    needs: {
      model: required,
      aliasRules: optional,
      payload: required,
    },
    provides: {
      payload: required,
    },
  },
  response: {
    needs: { response: required },
    provides: { response: required },
  },
  execute: async (req, scope) => {
    const flags = req.model.enabledFlags;
    let payload = applyOpenAIChatRoleCompatibility(req.payload, flags);
    if (req.aliasRules !== undefined) {
      payload = applyRulesToOpenAIChatCompletions(payload, req.aliasRules);
    }
    const isDeepSeek = hasFlag(flags, 'vendor-deepseek');
    if (isDeepSeek) payload = normalizeVendorDeepSeekOutbound(payload);
    if (hasFlag(flags, 'vendor-qwen')) payload = normalizeVendorQwenOutbound(payload);
    if (hasFlag(flags, 'vendor-mistral')) payload = normalizeVendorMistralOutbound(payload);

    const res = await scope.next(payload === req.payload ? req : { ...req, payload });
    if (!isDeepSeek || !res.response.ok) return res;

    const { head, value, usageModelKey } = res.response.value;
    const wrapped = transformStream(scope, value, (reader, producer) => (async function* (): AsyncGenerator<Result<OpenAIChatCompletionsStreamEventEx, UpstreamStreamError>> {
      try {
        for await (const item of reader) {
          if (producer.disposeSignal.aborted) return;
          if (!item.ok) {
            yield item;
            return;
          }
          if (isOpenAIChatCompletionsErrorEvent(item.value)) {
            yield item;
            continue;
          }
          const rewritten = rewriteDeepSeekInboundDeltas(item.value);
          yield rewritten === item.value ? item : ok(rewritten);
        }
      } finally {
        reader.discard();
      }
    })());

    return {
      ...res,
      response: upstreamOk(head, wrapped, usageModelKey),
    };
  },
});
