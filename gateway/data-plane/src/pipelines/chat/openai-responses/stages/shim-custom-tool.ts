import type { GatewayServices } from '../../../common/index.ts';
import { restoreLoweredStream } from '../../common/index.ts';
import { openaiResponsesInputError } from '../lib/errors.ts';
import { defineStep, required, service } from '@floway-dev/pipeline';
import { isLazyText, materializeLazyText } from '@floway-dev/protocols/common';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import { lowerOpenAIResponsesCustomTools } from '@floway-dev/translate/lowering';
import {
  operationOk,
  type ProtocolOperationResult,
  type UpstreamModel,
} from '@floway-dev/upstream';

export const shimOpenAIResponsesCustomToolStage = defineStep({
  name: 'gateway:openai-responses:shim-custom-tool',
  services: service<GatewayServices>(),
  request: {
    needs: {
      model: required<UpstreamModel>(),
      payload: required<CanonicalOpenAIResponsesPayload>(),
    },
    provides: {
      payload: required<CanonicalOpenAIResponsesPayload>(),
    },
  },
  response: {
    needs: { response: required<ProtocolOperationResult<'openaiResponses'>>() },
    provides: { response: required<ProtocolOperationResult<'openaiResponses'>>() },
  },
  shortCircuit: {
    response: required<ProtocolOperationResult<'openaiResponses'>>(),
  },
  execute: async (req, scope) => {
    if (req.model.options.openaiResponsesCustomTools !== 'shim') return await scope.next(req);

    let payload = req.payload;
    if (payload.input.some(item => item.type === 'custom_tool_call' && isLazyText(item.input))) {
      const blobCache = new Map<string, Promise<string>>();
      const input = await Promise.all(payload.input.map(async item =>
        item.type === 'custom_tool_call' && isLazyText(item.input)
          ? { ...item, input: await materializeLazyText(item.input, scope.services.fileStore, blobCache) }
          : item));
      payload = { ...payload, input };
    }

    const rewritten = lowerOpenAIResponsesCustomTools(payload);
    if (rewritten.kind === 'unchanged') return await scope.next(req);
    if (rewritten.kind === 'error') {
      return {
        response: openaiResponsesInputError({ message: rewritten.message, param: rewritten.param }),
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
