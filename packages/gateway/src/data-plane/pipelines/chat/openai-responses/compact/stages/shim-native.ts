import type { GatewayServices } from '../../../../common/index.ts';
import {
  restoreCollaborationCompactionOutput,
  rewriteCollaborationShimPayload,
} from '../../lib/collaboration-shim.ts';
import { expandShimCompactionItems } from '../../lib/compact.ts';
import { openaiResponsesInputError } from '../../lib/encode-http.ts';
import { prepareHostedToolsRequest } from '../../stages/run-hosted-tools/index.ts';
import {
  defineStep,
  required,
  service,
} from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import {
  lowerOpenAIResponsesAgentMessages,
  lowerOpenAIResponsesCustomTools,
  lowerOpenAIResponsesStandaloneToolOutputs,
  restoreOpenAIResponsesCustomToolCompactionOutput,
} from '@floway-dev/translate/lowering';
import {
  hasFlag,
  operationOk,
  type ProtocolOperationResult,
  type UpstreamModel,
} from '@floway-dev/upstream';

export const shimOpenAIResponsesCompactInputStage = defineStep({
  name: 'gateway:openai-responses-compact:shim-input',
  request: {
    needs: {
      model: required<UpstreamModel>(),
      payload: required<CanonicalOpenAIResponsesPayload>(),
    },
    provides: {
      payload: required<CanonicalOpenAIResponsesPayload>(),
    },
  },
  shortCircuit: {
    response: required<ProtocolOperationResult<'openaiResponsesCompact'>>(),
  },
  execute: async (req, scope) => {
    let input = req.payload.input;

    if (hasFlag(req.model, 'openai-responses-agent-message-shim')) {
      const lowered = lowerOpenAIResponsesAgentMessages(input);
      if (lowered.kind === 'error') {
        return { response: openaiResponsesInputError({ message: lowered.message, param: lowered.param }) };
      }
      if (lowered.kind === 'rewritten') input = lowered.input;
    }

    if (hasFlag(req.model, 'openai-responses-standalone-tool-output-shim')) {
      const lowered = lowerOpenAIResponsesStandaloneToolOutputs(input);
      if (lowered.kind === 'error') {
        return { response: openaiResponsesInputError({ message: lowered.message, param: lowered.param }) };
      }
      if (lowered.kind === 'rewritten') input = lowered.input;
    }

    const nextPayload = input === req.payload.input ? req.payload : { ...req.payload, input };
    const expanded = expandShimCompactionItems(nextPayload);
    return await scope.next(
      expanded === req.payload
        ? req
        : { ...req, payload: expanded },
    );
  },
});

export const shimOpenAIResponsesCompactCollaborationStage = defineStep({
  name: 'gateway:openai-responses-compact:shim-collaboration',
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
    needs: { response: required<ProtocolOperationResult<'openaiResponsesCompact'>>() },
    provides: { response: required<ProtocolOperationResult<'openaiResponsesCompact'>>() },
  },
  shortCircuit: {
    response: required<ProtocolOperationResult<'openaiResponsesCompact'>>(),
  },
  execute: async (req, scope) => {
    const collaboration = rewriteCollaborationShimPayload(req.payload, req.model);
    if (collaboration.kind === 'error') {
      return { response: collaboration.error };
    }
    if (collaboration.kind !== 'rewritten') {
      return await scope.next(req);
    }

    const res = await scope.next({ ...req, payload: collaboration.payload });
    if (!res.response.ok) return res;

    const { head, body } = res.response.value;
    const restored = restoreCollaborationCompactionOutput(
      body,
      collaboration.targetNamespace,
      collaboration.names,
    );
    return restored === body
      ? res
      : { ...res, response: operationOk(head, restored) };
  },
});

export const shimOpenAIResponsesCompactCustomToolStage = defineStep({
  name: 'gateway:openai-responses-compact:shim-custom-tool',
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
    needs: { response: required<ProtocolOperationResult<'openaiResponsesCompact'>>() },
    provides: { response: required<ProtocolOperationResult<'openaiResponsesCompact'>>() },
  },
  shortCircuit: {
    response: required<ProtocolOperationResult<'openaiResponsesCompact'>>(),
  },
  execute: async (req, scope) => {
    if (!hasFlag(req.model, 'custom-tool-shim')) return await scope.next(req);

    const customTool = lowerOpenAIResponsesCustomTools(req.payload);
    if (customTool.kind === 'error') {
      return {
        response: openaiResponsesInputError({ message: customTool.message, param: customTool.param }),
      };
    }
    if (customTool.kind !== 'rewritten') {
      return await scope.next(req);
    }

    const res = await scope.next({ ...req, payload: customTool.payload });
    if (!res.response.ok) return res;

    const { head, body } = res.response.value;
    const restored = restoreOpenAIResponsesCustomToolCompactionOutput(body, customTool.plan);
    return restored === body
      ? res
      : { ...res, response: operationOk(head, restored) };
  },
});

export const prepareOpenAIResponsesCompactHostedToolsStage = defineStep({
  name: 'gateway:openai-responses-compact:prepare-hosted-tools',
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
  shortCircuit: {
    response: required<ProtocolOperationResult<'openaiResponsesCompact'>>(),
  },
  execute: async (req, scope) => {
    const hosted = await prepareHostedToolsRequest(req.payload, req.model, scope);
    if (hosted.kind === 'error') {
      return { response: hosted.error };
    }
    return await scope.next(
      hosted.kind === 'active'
        ? { ...req, payload: hosted.payload }
        : req,
    );
  },
});

// Strip gateway-only `store` and `stream` before native compact dispatch.
export const stripOpenAIResponsesCompactRequestFlagsStage = defineStep({
  name: 'gateway:openai-responses-compact:strip-request-flags',
  request: {
    needs: {
      payload: required<CanonicalOpenAIResponsesPayload>(),
    },
    provides: {
      payload: required<CanonicalOpenAIResponsesPayload>(),
    },
  },
  execute: async (req, scope) => {
    if (!('store' in req.payload) && !('stream' in req.payload)) {
      return await scope.next(req);
    }
    const { store: _store, stream: _stream, ...payload } = req.payload;
    return await scope.next({
      ...req,
      payload,
    });
  },
});
