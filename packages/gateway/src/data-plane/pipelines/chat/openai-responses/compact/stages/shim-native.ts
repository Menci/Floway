import { gatewayCoreResponseSlots, type GatewayServices } from '../../../../common/index.ts';
import {
  restoreCollaborationCompactionOutput,
  rewriteCollaborationShimPayload,
} from '../../lib/collaboration-shim.ts';
import { lowerCompactInputShims } from '../../lib/compact.ts';
import {
  restoreCustomToolCompactionOutput,
  rewriteCustomToolShimPayload,
} from '../../lib/custom-tool-shim.ts';
import { prepareHostedToolsRequest } from '../../stages/run-hosted-tools/index.ts';
import {
  defineStep,
  required,
  service,
} from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import { operationOk, type UpstreamModel } from '@floway-dev/upstream';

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
  shortCircuit: gatewayCoreResponseSlots<'openaiResponsesCompact'>(),
  execute: async (req, scope) => {
    const prepared = lowerCompactInputShims(req.payload, req.model);
    if (!prepared.ok) {
      return prepared.outcome;
    }
    return await scope.next(
      prepared.payload === req.payload
        ? req
        : { ...req, payload: prepared.payload },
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
    needs: gatewayCoreResponseSlots<'openaiResponsesCompact'>(),
    provides: gatewayCoreResponseSlots<'openaiResponsesCompact'>(),
  },
  shortCircuit: gatewayCoreResponseSlots<'openaiResponsesCompact'>(),
  execute: async (req, scope) => {
    const collaboration = rewriteCollaborationShimPayload(req.payload, req.model);
    if (collaboration.kind === 'error') {
      return collaboration.outcome;
    }
    if (collaboration.kind !== 'rewritten') {
      return await scope.next(req);
    }

    const res = await scope.next({ ...req, payload: collaboration.payload });
    if (!res.response.ok) return res;

    const { head, value } = res.response.value;
    const restored = restoreCollaborationCompactionOutput(
      value,
      collaboration.targetNamespace,
      collaboration.names,
    );
    return restored === value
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
    needs: gatewayCoreResponseSlots<'openaiResponsesCompact'>(),
    provides: gatewayCoreResponseSlots<'openaiResponsesCompact'>(),
  },
  shortCircuit: gatewayCoreResponseSlots<'openaiResponsesCompact'>(),
  execute: async (req, scope) => {
    const customTool = rewriteCustomToolShimPayload(req.payload, req.model);
    if (customTool.kind === 'error') {
      return customTool.outcome;
    }
    if (customTool.kind !== 'rewritten') {
      return await scope.next(req);
    }

    const res = await scope.next({ ...req, payload: customTool.payload });
    if (!res.response.ok) return res;

    const { head, value } = res.response.value;
    const restored = restoreCustomToolCompactionOutput(value, customTool.plan);
    return restored === value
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
  shortCircuit: gatewayCoreResponseSlots<'openaiResponsesCompact'>(),
  execute: async (req, scope) => {
    const hosted = await prepareHostedToolsRequest(req.payload, req.model, scope);
    if (hosted.kind === 'error') {
      return hosted.outcome;
    }
    return await scope.next(
      hosted.kind === 'active'
        ? { ...req, payload: hosted.payload }
        : req,
    );
  },
});
