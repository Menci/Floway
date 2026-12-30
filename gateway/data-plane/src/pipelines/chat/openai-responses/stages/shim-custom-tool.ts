import type { GatewayServices } from '../../../common/index.ts';
import { restoreLoweredStream } from '../../common/index.ts';
import { openaiResponsesInputError } from '../lib/errors.ts';
import { unspillLazyFields, type TextValue } from '@floway-dev/json-shared';
import { defineStep, required, service } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import { lowerOpenAIResponsesCustomTools } from '@floway-dev/translate/lowering';
import {
  operationOk,
  type ProtocolOperationResult,
  type UpstreamModel,
} from '@floway-dev/upstream';

const lowerCustomToolsForTarget = async (
  req: {
    readonly model: UpstreamModel;
    readonly payload: CanonicalOpenAIResponsesPayload<TextValue>;
  },
  fileStore: GatewayServices['fileStore'],
) => {
  if (req.model.options.openaiResponsesCustomTools !== 'shim') return { kind: 'unchanged' as const };
  const payload = await unspillLazyFields(
    req.payload,
    fileStore,
    (parent, key) => parent.type === 'custom_tool_call' && key === 'input',
  );
  return lowerOpenAIResponsesCustomTools(payload);
};

export const shimOpenAIResponsesCustomToolStage = defineStep({
  name: 'gateway:openai-responses:shim-custom-tool',
  services: service<GatewayServices>(),
  request: {
    needs: {
      model: required<UpstreamModel>(),
      payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
    },
    provides: {
      payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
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
    const rewritten = await lowerCustomToolsForTarget(req, scope.services.fileStore);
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

export const shimOpenAIResponsesInputTokensCustomToolStage = defineStep({
  name: 'gateway:openai-responses-input-tokens:shim-custom-tool',
  services: service<GatewayServices>(),
  request: {
    needs: {
      model: required<UpstreamModel>(),
      payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
    },
    provides: {
      payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
    },
  },
  shortCircuit: {
    response: required<ProtocolOperationResult<'openaiResponsesInputTokens'>>(),
  },
  execute: async (req, scope) => {
    const rewritten = await lowerCustomToolsForTarget(req, scope.services.fileStore);
    if (rewritten.kind === 'unchanged') return await scope.next(req);
    if (rewritten.kind === 'error') {
      return {
        response: openaiResponsesInputError({ message: rewritten.message, param: rewritten.param }),
      };
    }
    return await scope.next({
      ...req,
      payload: rewritten.payload,
    });
  },
});
