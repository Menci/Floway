import { restoreLoweredStream } from '../../common/index.ts';
import { anthropicMessagesGatewayError } from '../lib/errors.ts';
import type { TextValue } from '@floway-dev/json-shared';
import { defineStep, required } from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import { lowerAnthropicMessagesTopLevelUnionToolSchemas } from '@floway-dev/translate/lowering';
import {
  operationOk,
  type ProtocolOperationResult,
  type UpstreamModel,
} from '@floway-dev/upstream';

export const shimAnthropicMessagesTopLevelUnionToolSchemaStage = defineStep({
  name: 'gateway:anthropic-messages:shim-top-level-union-tool-schema',
  request: {
    needs: {
      model: required<UpstreamModel>(),
      payload: required<AnthropicMessagesPayload<TextValue>>(),
    },
    provides: {
      payload: required<AnthropicMessagesPayload<TextValue>>(),
    },
  },
  response: {
    needs: { response: required<ProtocolOperationResult<'anthropicMessages'>>() },
    provides: { response: required<ProtocolOperationResult<'anthropicMessages'>>() },
  },
  shortCircuit: {
    response: required<ProtocolOperationResult<'anthropicMessages'>>(),
  },
  execute: async (req, scope) => {
    if (req.model.options.anthropicMessagesTopLevelUnionToolSchema !== 'envelope') {
      return await scope.next(req);
    }

    const rewritten = lowerAnthropicMessagesTopLevelUnionToolSchemas(req.payload);
    if (rewritten.kind === 'unchanged') return await scope.next(req);
    if (rewritten.kind === 'error') {
      return {
        response: anthropicMessagesGatewayError(400, 'invalid_request_error', rewritten.message),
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

export const shimAnthropicMessagesCountTokensTopLevelUnionToolSchemaStage = defineStep({
  name: 'gateway:anthropic-messages-count-tokens:shim-top-level-union-tool-schema',
  request: {
    needs: {
      model: required<UpstreamModel>(),
      payload: required<AnthropicMessagesPayload<TextValue>>(),
    },
    provides: {
      payload: required<AnthropicMessagesPayload<TextValue>>(),
    },
  },
  shortCircuit: {
    response: required<ProtocolOperationResult<'anthropicMessagesCountTokens'>>(),
  },
  execute: async (req, scope) => {
    if (req.model.options.anthropicMessagesTopLevelUnionToolSchema !== 'envelope') {
      return await scope.next(req);
    }

    const rewritten = lowerAnthropicMessagesTopLevelUnionToolSchemas(req.payload);
    if (rewritten.kind === 'unchanged') return await scope.next(req);
    if (rewritten.kind === 'error') {
      return {
        response: anthropicMessagesGatewayError(400, 'invalid_request_error', rewritten.message),
      };
    }

    return await scope.next({
      ...req,
      payload: rewritten.payload,
    });
  },
});
