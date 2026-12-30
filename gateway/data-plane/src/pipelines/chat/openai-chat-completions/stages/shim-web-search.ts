import { z } from 'zod';

import {
  isAbortedOperationStreamError,
  operationStreamErrorToError,
  protocolError,
  type GatewayServices,
  type UpstreamTranslationMeta,
} from '../../../common/index.ts';
import { openaiErrorHttpStatus } from '../../../common/lib/openai-errors.ts';
import { formatSearchResultsText, renderSearchOutcomeEntries } from '../../../common/lib/openai-search/render.ts';
import { openAISearchRequestOptions } from '../../../common/lib/openai-search/settings.ts';
import { openaiChatCompletionsInputError } from '../lib/errors.ts';
import { openaiChatCompletionsTargetPicker } from '../lib/shape.ts';
import { sumChatSearchUsage } from '../lib/usage.ts';
import { shortId } from '@floway-dev/gateway-runtime';
import { isJsonObject, parseJSONWithRawNumbers, type TextValue } from '@floway-dev/json-shared';
import { defineStep, deleteHeader, optional, required, service, transformStream } from '@floway-dev/pipeline';
import { openaiErrorBody } from '@floway-dev/protocols/common';
import { OPENAI_ALPHA_SEARCH_CONTEXT_SIZES } from '@floway-dev/protocols/openai-alpha-search';
import {
  createOpenAIChatCompletionsEventAccumulator,
  isOpenAIChatCompletionsErrorEvent,
  toOpenAIChatCompletionsInputAssistantMessage,
  type OpenAIChatCompletionsFunctionTool,
  type OpenAIChatCompletionsPayloadEx,
} from '@floway-dev/protocols/openai-chat-completions';
import { abortedError, operationOk, rawError, type ProtocolOperationResult, type UpstreamModel } from '@floway-dev/upstream';

// https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create
const chatSearchOptions = z.strictObject({
  search_context_size: z.enum(OPENAI_ALPHA_SEARCH_CONTEXT_SIZES).exactOptional(),
  user_location: z.strictObject({
    type: z.literal('approximate'),
    approximate: z.strictObject({
      city: z.string().exactOptional(),
      region: z.string().exactOptional(),
      country: z.string().exactOptional(),
      timezone: z.string().exactOptional(),
    }),
  }).nullable().exactOptional(),
});

const searchFailure = (message: string) => ({
  attemptCommitted: true,
  response: protocolError(502, openaiErrorBody(message, 'api_error')),
});

const parseQuery = (json: string): string | undefined => {
  let args: unknown;
  try {
    args = parseJSONWithRawNumbers(json);
  } catch {
    return undefined;
  }
  return isJsonObject(args) && Object.keys(args).length === 1 && typeof args.query === 'string' ? args.query.trim() : undefined;
};

// Chat searches before answering. Both turns use the same selected candidate
// and go through the ordinary Chat route and its per-call metering.
// https://developers.openai.com/api/docs/guides/tools-web-search/#chat-completions
export const shimChatWebSearchStage = defineStep({
  name: 'gateway:openai-chat-completions:shim-web-search',
  services: service<GatewayServices>(),
  request: {
    needs: {
      payload: required<OpenAIChatCompletionsPayloadEx<TextValue>>(),
      model: required<UpstreamModel>(),
    },
    provides: { payload: required<OpenAIChatCompletionsPayloadEx<TextValue>>() },
  },
  response: {
    needs: { response: required<ProtocolOperationResult<'openaiChatCompletions'>>() },
    provides: { response: required<ProtocolOperationResult<'openaiChatCompletions'>>(), attemptCommitted: optional<boolean>() },
  },
  shortCircuit: {
    response: required<ProtocolOperationResult<'openaiChatCompletions'>>(),
    upstreamTranslation: optional<UpstreamTranslationMeta>(),
    attemptCommitted: optional<boolean>(),
  },
  execute: async (req, scope) => {
    if (req.payload.web_search_options == null) return await scope.next(req);
    const target = openaiChatCompletionsTargetPicker.pick(req.model.endpoints);
    // Preserve the open Chat wire on standard endpoints. The configured
    // compatibility dialects use other controls or strip web_search_options.
    // https://www.alibabacloud.com/help/en/model-studio/web-search
    // https://docs.mistral.ai/api/endpoint/chat
    // https://api-docs.deepseek.com/api/create-chat-completion/
    if (target === 'openaiChatCompletions' && req.model.options.vendorDialect === 'standard') return await scope.next(req);

    const { web_search_options, ...answer } = req.payload;
    const parsed = chatSearchOptions.safeParse(web_search_options);
    if (!parsed.success) {
      const issue = parsed.error.issues[0]!;
      return { response: openaiChatCompletionsInputError({ message: issue.message, param: ['web_search_options', ...issue.path].join('.') }) };
    }

    const backend = await scope.services.localWebSearch.resolveBackend();
    if (scope.signal.aborted) return { response: abortedError(scope.signal) };
    if (backend.type !== 'enabled') {
      return { response: protocolError(503, openaiErrorBody('Chat web search requires a configured search backend.', 'api_error')) };
    }

    const { user_location, search_context_size } = parsed.data;
    const location = user_location?.approximate;
    const locationHint = location && Object.values(location).some(Boolean) ? ` Approximate user location: ${JSON.stringify(location)}.` : '';
    const name = shortId('web_search');
    const tool: OpenAIChatCompletionsFunctionTool = {
      type: 'function',
      function: {
        name,
        description: `Issue one web search for the current question.${locationHint}`,
        parameters: {
          type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false,
        },
      },
    };
    // Only the answer uses the client's output constraints and tool selection.
    // The target's default planning budget can include hidden reasoning tokens.
    // https://developers.openai.com/api/docs/guides/reasoning/
    const {
      stop: _stop, response_format: _format, functions: _functions, function_call: _choice,
      prediction: _prediction, logit_bias: _bias, logprobs: _logprobs, top_logprobs: _top,
      modalities: _modalities, audio: _audio, max_tokens: _limit, max_completion_tokens: _completionLimit, ...planning
    } = answer;
    const deepSeek = target === 'openaiChatCompletions' && req.model.options.vendorDialect === 'deepseek';
    const first = scope.next({
      ...req,
      payload: {
        ...planning, n: 1, tools: [tool], parallel_tool_calls: false,
        // Named tool choice requires non-thinking mode on this dialect.
        // https://api-docs.deepseek.com/api/create-chat-completion/
        ...(deepSeek ? { reasoning_effort: 'none' as const } : {}),
        tool_choice: { type: 'function', function: { name } },
      },
    });
    const accumulator = createOpenAIChatCompletionsEventAccumulator();
    try {
      const res = await first;
      if (!res.response.ok) return res;
      const { head, body } = res.response.value;
      const reader = scope.open(body);
      try {
        for await (const item of reader) {
          if (!item.ok) {
            if (scope.signal.aborted || isAbortedOperationStreamError(item.error)) return { response: abortedError(scope.signal) };
            throw operationStreamErrorToError(item.error);
          }
          if (isOpenAIChatCompletionsErrorEvent(item.value)) {
            const status = typeof item.value.error === 'string' ? 502 : openaiErrorHttpStatus(item.value.error);
            const errorHead = { status, headers: deleteHeader(head.headers, 'content-type') };
            return { ...res, response: rawError(errorHead, { kind: 'json', value: item.value }), attemptCommitted: true };
          }
          accumulator.accept(item.value);
        }
      } finally {
        reader.discard();
      }
    } finally {
      scope.cancel(first);
    }
    if (scope.signal.aborted) return { response: abortedError(scope.signal) };
    const { choices, usage } = accumulator.result();
    const choice = choices[0];
    const calls = choice?.message.tool_calls;
    const call = calls?.[0];
    if (choices.length !== 1 || (choice?.finish_reason !== 'tool_calls' && choice?.finish_reason !== 'stop') || calls?.length !== 1
      || call?.type !== 'function' || call.function.name !== name || !call.id) {
      return searchFailure('Expected one web search tool call from the model.');
    }
    const query = parseQuery(call.function.arguments);
    if (!query) return searchFailure('The model returned an invalid web search query.');

    const session = scope.services.localWebSearch.createSession({ apiKeyId: scope.services.auth.apiKey.id });
    const result = await session.execute({
      operations: [{ id: 0, kind: 'search', query }],
      ...openAISearchRequestOptions({ search_context_size, user_location: location }, undefined),
    }, scope.signal);
    if (scope.signal.aborted) return { response: abortedError(scope.signal) };
    const outcome = result.outcomes[0]!;
    if (outcome.status === 'failed') return searchFailure(outcome.error.message ?? outcome.error.code);
    const output = formatSearchResultsText(query, renderSearchOutcomeEntries(outcome));
    const assistant = toOpenAIChatCompletionsInputAssistantMessage(choice.message);
    // DeepSeek requests carrying tools require reasoning_content in history.
    // The non-thinking query turn has no reasoning to replay.
    // https://api-docs.deepseek.com/guides/thinking_mode/
    if (deepSeek && answer.tools?.length && assistant.reasoning_text == null && assistant.reasoning_items == null) {
      assistant.reasoning_text = '';
    }
    // Keep a declaration for the historical tool_use without allowing another
    // search. Client tools and selectors always take precedence.
    // https://platform.claude.com/docs/en/agents-and-tools/tool-use/handle-tool-calls
    const needsHistoryTool = target === 'anthropicMessages' && !answer.tools?.length && !answer.functions?.length;
    const res = await scope.next({
      ...req,
      payload: {
        ...answer,
        ...(needsHistoryTool ? { tools: [tool], tool_choice: 'none' as const } : {}),
        messages: [
          ...answer.messages,
          assistant,
          { role: 'tool', tool_call_id: call.id, content: output },
        ],
      },
    });
    if (!res.response.ok) return { ...res, attemptCommitted: true };
    if (!usage) return res;
    const { head, body } = res.response.value;
    const stream = transformStream(scope, body, (event, controller) => {
      controller.emit(isOpenAIChatCompletionsErrorEvent(event) || !event.usage
        ? event
        : { ...event, usage: sumChatSearchUsage(usage, event.usage) });
    });
    return { ...res, response: operationOk(head, stream) };
  },
});
