import { applyRulesToOpenAIChatCompletions } from '../../common/index.ts';
import {
  applyOpenAIChatRoleCompatibility,
  normalizeVendorDeepSeekOutbound,
  normalizeVendorMistralOutbound,
  normalizeVendorQwenOutbound,
  rewriteDeepSeekInboundDeltas,
  shapeOpenAIChatCompletionsEgressPayload,
} from '../lib/shape.ts';
import {
  carryResources,
  defineStep,
  ok,
  optional,
  required,
  transformStream,
  type Result,
} from '@floway-dev/pipeline';
import type { AliasRules } from '@floway-dev/protocols/common';
import {
  isOpenAIChatCompletionsErrorEvent,
  type OpenAIChatCompletionsPayloadEx,
  type OpenAIChatCompletionsStreamEventEx,
} from '@floway-dev/protocols/openai-chat-completions';
import {
  hasFlag,
  type UpstreamModel,
  type ProtocolOperationError,
  type ProtocolResponse,
  type OperationStreamError,
} from '@floway-dev/upstream';

export const shapeOpenAIChatCompletionsEgressStage = defineStep({
  name: 'gateway:openai-chat-completions:shape-egress',
  request: {
    needs: {
      model: required<UpstreamModel>(),
      aliasRules: optional<AliasRules>(),
      payload: required<OpenAIChatCompletionsPayloadEx>(),
    },
    provides: {
      payload: required<OpenAIChatCompletionsPayloadEx>(),
    },
  },
  response: {
    needs: {
      response: required<Result<ProtocolResponse<'openaiChatCompletions'>, ProtocolOperationError<'openaiChatCompletions'>>>(),
    },
    provides: {
      response: required<Result<ProtocolResponse<'openaiChatCompletions'>, ProtocolOperationError<'openaiChatCompletions'>>>(),
    },
  },
  execute: async (req, scope) => {
    const flags = req.model.enabledFlags;
    let payload = shapeOpenAIChatCompletionsEgressPayload(req.payload, flags);
    payload = applyOpenAIChatRoleCompatibility(payload, flags);
    if (req.aliasRules !== undefined) {
      payload = applyRulesToOpenAIChatCompletions(payload, req.aliasRules);
    }
    const isDeepSeek = hasFlag(flags, 'vendor-deepseek');
    if (isDeepSeek) payload = normalizeVendorDeepSeekOutbound(payload);
    if (hasFlag(flags, 'vendor-qwen')) payload = normalizeVendorQwenOutbound(payload);
    if (hasFlag(flags, 'vendor-mistral')) payload = normalizeVendorMistralOutbound(payload);

    const res = await scope.next(payload === req.payload ? req : { ...req, payload });
    if (!isDeepSeek || !res.response.ok) return res;

    const wrapped = transformStream(scope, res.response.value, reader => (async function* (): AsyncGenerator<Result<OpenAIChatCompletionsStreamEventEx, OperationStreamError>> {
      try {
        for await (const item of reader) {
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
      response: carryResources(ok(wrapped), wrapped),
    };
  },
});
