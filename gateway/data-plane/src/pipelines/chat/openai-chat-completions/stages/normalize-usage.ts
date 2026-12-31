import {
  isZeroTotalOpenAIChatUsage,
  normalizeOpenAIChatUsageObject,
} from '../lib/usage.ts';
import {
  defineStep,
  required,
  transformStream,
} from '@floway-dev/pipeline';
import {
  isOpenAIChatCompletionsErrorEvent,
} from '@floway-dev/protocols/openai-chat-completions';
import {
  operationOk,
  type ProtocolOperationResult,
  type UpstreamModel,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

// Runs in target below metering so billing, translation, and client egress all
// observe canonical OpenAI usage chunks.
export const normalizeOpenAIChatCompletionsUsageStage = defineStep({
  name: 'gateway:openai-chat-completions:normalize-usage',
  request: {
    needs: {
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModel>(),
    },
  },
  response: {
    needs: {
      response: required<ProtocolOperationResult<'openaiChatCompletions'>>(),
    },
    provides: {
      response: required<ProtocolOperationResult<'openaiChatCompletions'>>(),
    },
  },
  execute: async (req, scope) => {
    const declaredExclusive = req.model.options.usageCachedTokensAccounting === 'exclusive';
    const reasoningAccounting = req.model.options.usageReasoningTokensAccounting;
    const identity = `${req.upstream.id}/${req.model.id}`;

    const res = await scope.next(req);
    if (!res.response.ok) return res;

    const { head, body } = res.response.value;
    const options = { declaredExclusive, reasoningAccounting, identity };
    const wrapped = transformStream(scope, body, (chunk, ctrl) => {
      if (isOpenAIChatCompletionsErrorEvent(chunk) || chunk.usage === null || typeof chunk.usage !== 'object') {
        ctrl.emit(chunk);
        return;
      }

      const placeholder = isZeroTotalOpenAIChatUsage(chunk.usage);
      const usage = placeholder ? null : normalizeOpenAIChatUsageObject(chunk.usage, options);
      if (chunk.choices.length > 0) {
        const { usage: _stripped, ...withoutUsage } = chunk;
        ctrl.emit(withoutUsage);
        if (usage !== null) ctrl.emit({ ...withoutUsage, choices: [], usage });
      } else if (usage !== null) {
        ctrl.emit(usage === chunk.usage ? chunk : { ...chunk, usage });
      }
    });

    return {
      ...res,
      response: operationOk(head, wrapped),
    };
  },
});
