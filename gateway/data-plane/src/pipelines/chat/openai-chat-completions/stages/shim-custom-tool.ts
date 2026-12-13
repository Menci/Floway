import type { GatewayServices } from '../../../common/index.ts';
import { restoreLoweredStream } from '../../common/index.ts';
import { openaiChatCompletionsInputError } from '../lib/errors.ts';
import { defineStep, required, service } from '@floway-dev/pipeline';
import { isLazyText, materializeLazyText, type LazyText } from '@floway-dev/protocols/common';
import type {
  OpenAIChatCompletionsMessage,
  OpenAIChatCompletionsPayloadEx,
  OpenAIChatCompletionsToolCall,
} from '@floway-dev/protocols/openai-chat-completions';
import { lowerOpenAIChatCompletionsCustomTools } from '@floway-dev/translate/lowering';
import {
  operationOk,
  type ProtocolOperationResult,
  type UpstreamModel,
} from '@floway-dev/upstream';

const isLazyCustomCall = (
  call: OpenAIChatCompletionsToolCall,
): call is Extract<OpenAIChatCompletionsToolCall, { type: 'custom' }> & { custom: { input: LazyText } } =>
  call.type === 'custom' && isLazyText(call.custom.input);

const hasLazyCustomCall = (
  message: OpenAIChatCompletionsMessage,
): message is Extract<OpenAIChatCompletionsMessage, { role: 'assistant' }> & { tool_calls: OpenAIChatCompletionsToolCall[] } =>
  message.role === 'assistant'
  && Array.isArray(message.tool_calls)
  && message.tool_calls.some(isLazyCustomCall);

export const shimOpenAIChatCompletionsCustomToolStage = defineStep({
  name: 'gateway:openai-chat-completions:shim-custom-tool',
  services: service<GatewayServices>(),
  request: {
    needs: {
      model: required<UpstreamModel>(),
      payload: required<OpenAIChatCompletionsPayloadEx>(),
    },
    provides: {
      payload: required<OpenAIChatCompletionsPayloadEx>(),
    },
  },
  response: {
    needs: { response: required<ProtocolOperationResult<'openaiChatCompletions'>>() },
    provides: { response: required<ProtocolOperationResult<'openaiChatCompletions'>>() },
  },
  shortCircuit: {
    response: required<ProtocolOperationResult<'openaiChatCompletions'>>(),
  },
  execute: async (req, scope) => {
    if (req.model.options.openaiChatCompletionsCustomTools !== 'shim') return await scope.next(req);

    let payload = req.payload;
    if (payload.messages.some(hasLazyCustomCall)) {
      const blobCache = new Map<string, Promise<string>>();
      const messages = await Promise.all(payload.messages.map(async message => {
        if (!hasLazyCustomCall(message)) return message;
        const toolCalls = await Promise.all(message.tool_calls.map(async call =>
          isLazyCustomCall(call)
            ? { ...call, custom: { ...call.custom, input: await materializeLazyText(call.custom.input, scope.services.fileStore, blobCache) } }
            : call));
        return { ...message, tool_calls: toolCalls };
      }));
      payload = { ...payload, messages };
    }

    const rewritten = lowerOpenAIChatCompletionsCustomTools(payload);
    if (rewritten.kind === 'unchanged') return await scope.next(req);
    if (rewritten.kind === 'error') {
      return {
        response: openaiChatCompletionsInputError({ message: rewritten.message, param: rewritten.param }),
      };
    }

    const res = await scope.next({
      ...req,
      payload: rewritten.payload,
    });
    if (!res.response.ok) return res;

    const { head, body: stream } = res.response.value;
    return {
      ...res,
      response: operationOk(head, restoreLoweredStream(scope, stream, rewritten.createStreamRestorer())),
    };
  },
});
