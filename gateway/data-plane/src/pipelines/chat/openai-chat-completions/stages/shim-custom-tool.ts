import type { GatewayServices } from '../../../common/index.ts';
import { restoreLoweredStream } from '../../common/index.ts';
import { openaiChatCompletionsInputError } from '../lib/errors.ts';
import { defineStep, required, service } from '@floway-dev/pipeline';
import { unspillLazyFields, type TextValue } from '@floway-dev/protocols/common';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import { lowerOpenAIChatCompletionsCustomTools } from '@floway-dev/translate/lowering';
import {
  operationOk,
  type ProtocolOperationResult,
  type UpstreamModel,
} from '@floway-dev/upstream';

export const shimOpenAIChatCompletionsCustomToolStage = defineStep({
  name: 'gateway:openai-chat-completions:shim-custom-tool',
  services: service<GatewayServices>(),
  request: {
    needs: {
      model: required<UpstreamModel>(),
      payload: required<OpenAIChatCompletionsPayloadEx<TextValue>>(),
    },
    provides: {
      payload: required<OpenAIChatCompletionsPayloadEx<TextValue>>(),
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

    const payload = await unspillLazyFields(
      req.payload,
      scope.services.fileStore,
      (parent, key) => parent.type === 'custom' && key === 'custom',
    );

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
