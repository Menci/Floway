import { z } from 'zod';

import {
  translatedResponseEdge,
  type GatewayServices,
} from '../../../common/index.ts';
import { executePairwiseTranslation } from '../../common/index.ts';
import { openaiChatCompletionsInputError } from '../lib/errors.ts';
import { openaiChatCompletionsTargetPicker } from '../lib/shape.ts';
import type { TextValue } from '@floway-dev/json-shared';
import {
  defineBranch,
  required,
  service,
} from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import type { GeminiGenerateContentPayload } from '@floway-dev/protocols/gemini-generate-content';
import { OPENAI_ALPHA_SEARCH_CONTEXT_SIZES } from '@floway-dev/protocols/openai-alpha-search';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import type { CanonicalOpenAIResponsesPayload, OpenAIResponsesWebSearchTool } from '@floway-dev/protocols/openai-responses';
import {
  routeOpenAIChatCompletionsViaAnthropicMessages,
  routeOpenAIChatCompletionsViaGeminiGenerateContent,
  routeOpenAIChatCompletionsViaOpenAIResponses,
} from '@floway-dev/translate';
import type {
  OpenAIResponsesAction,
  ProtocolOperationResult,
  UpstreamModel,
} from '@floway-dev/upstream';

// Chat nests the approximate location and asks the model to search before answering.
// https://developers.openai.com/api/docs/guides/tools-web-search/#chat-completions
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

export const routeOpenAIChatCompletionsTargetStage = defineBranch({
  name: 'gateway:openai-chat-completions:route-target',
  services: service<GatewayServices>(),
  request: {
    model: required<UpstreamModel>(),
    payload: required<OpenAIChatCompletionsPayloadEx<TextValue>>(),
  },
  shortCircuit: {
    response: required<ProtocolOperationResult<'openaiChatCompletions'>>(),
  },
  to: {
    self: {},
    webSearch: {
      request: {
        provides: {
          payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
          action: required<OpenAIResponsesAction>(),
        },
      },
      response: translatedResponseEdge<'openaiChatCompletions', 'openaiResponses'>(),
    },
    anthropicMessages: {
      request: {
        provides: {
          payload: required<AnthropicMessagesPayload<TextValue>>(),
          anthropicBeta: required<readonly string[]>(),
        },
      },
      response: translatedResponseEdge<'openaiChatCompletions', 'anthropicMessages'>(),
    },
    openaiResponses: {
      request: {
        provides: {
          payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
          action: required<OpenAIResponsesAction>(),
        },
      },
      response: translatedResponseEdge<'openaiChatCompletions', 'openaiResponses'>(),
    },
    geminiGenerateContent: {
      request: {
        provides: {
          payload: required<GeminiGenerateContentPayload<TextValue>>(),
        },
      },
      response: translatedResponseEdge<'openaiChatCompletions', 'geminiGenerateContent'>(),
    },
  },
  execute: async (req, scope) => {
    const targetApi = openaiChatCompletionsTargetPicker.pick(req.model.endpoints);
    if (targetApi === 'openaiChatCompletions' && (req.payload.web_search_options == null || req.model.options.openaiResponsesWebSearch === 'native')) {
      return await scope.to.self(req);
    }

    // Keep hosted search ownership in the Responses loop. A client function
    // named web_search alone must never opt into gateway execution.
    if (req.payload.web_search_options != null) {
      const parsed = chatSearchOptions.safeParse(req.payload.web_search_options);
      if (!parsed.success) {
        const issue = parsed.error.issues[0]!;
        return { response: openaiChatCompletionsInputError({ message: issue.message, param: ['web_search_options', ...issue.path].join('.') }) };
      }
      const { user_location, ...settings } = parsed.data;
      const tool: OpenAIResponsesWebSearchTool = {
        type: 'web_search', ...settings,
        ...(user_location ? { user_location: { type: user_location.type, ...user_location.approximate } } : {}),
      };
      const choice = req.payload.tool_choice ?? req.payload.function_call;
      if (choice != null && choice !== 'auto' && choice !== 'required') {
        return {
          response: openaiChatCompletionsInputError({
            message: 'The selected tool choice does not allow the search required by web_search_options.',
            param: req.payload.tool_choice == null ? 'function_call' : 'tool_choice',
          }),
        };
      }
      return await executePairwiseTranslation({
        sourceApi: 'openaiChatCompletions',
        targetApi: 'openaiResponses',
        model: req.model,
        payload: req.payload,
        scope,
        translate: (payload, options) => routeOpenAIChatCompletionsViaOpenAIResponses({ ...payload, stream: true }, options),
        renderInputError: openaiChatCompletionsInputError,
        callTarget: payload => scope.to.webSearch({
          ...req,
          payload: {
            ...payload,
            tools: [...(payload.tools ?? []), tool],
            tool_choice: { type: 'web_search' },
          },
          action: 'generate',
        }),
      });
    }

    if (targetApi === 'anthropicMessages') {
      return await executePairwiseTranslation({
        sourceApi: 'openaiChatCompletions',
        targetApi: 'anthropicMessages',
        model: req.model,
        payload: req.payload,
        scope,
        translate: (payload, options) => routeOpenAIChatCompletionsViaAnthropicMessages(
          { ...payload, stream: true },
          options,
        ),
        renderInputError: openaiChatCompletionsInputError,
        callTarget: targetPayload => scope.to.anthropicMessages({
          ...req,
          payload: targetPayload,
          anthropicBeta: [],
        }),
      });
    }

    if (targetApi === 'openaiResponses') {
      return await executePairwiseTranslation({
        sourceApi: 'openaiChatCompletions',
        targetApi: 'openaiResponses',
        model: req.model,
        payload: req.payload,
        scope,
        translate: (payload, options) => routeOpenAIChatCompletionsViaOpenAIResponses(
          { ...payload, stream: true },
          options,
        ),
        renderInputError: openaiChatCompletionsInputError,
        callTarget: targetPayload => scope.to.openaiResponses({
          ...req,
          payload: targetPayload,
          action: 'generate',
        }),
      });
    }

    return await executePairwiseTranslation({
      sourceApi: 'openaiChatCompletions',
      targetApi: 'geminiGenerateContent',
      model: req.model,
      payload: req.payload,
      scope,
      translate: (payload, options) => routeOpenAIChatCompletionsViaGeminiGenerateContent(
        { ...payload, stream: true },
        options,
      ),
      renderInputError: openaiChatCompletionsInputError,
      callTarget: targetPayload => scope.to.geminiGenerateContent({ ...req, payload: targetPayload }),
    });
  },
});
