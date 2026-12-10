import type { GatewayServices } from '../../../../common/index.ts';
import { chatBodyResponseSlots } from '../../../common/index.ts';
import {
  restoreCollaborationCompactionOutput,
  rewriteCollaborationShimPayload,
} from '../../lib/collaboration-shim.ts';
import {
  restoreCustomToolCompactionOutput,
  rewriteCustomToolShimPayload,
} from '../../lib/custom-tool-shim.ts';
import { prepareHostedToolsRequest } from '../../stages/run-hosted-tools/index.ts';
import {
  defineStep,
  ok,
  required,
  service,
} from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import type { UpstreamModel } from '@floway-dev/upstream';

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
    needs: chatBodyResponseSlots<'openaiResponsesCompact'>(),
    provides: chatBodyResponseSlots<'openaiResponsesCompact'>(),
  },
  shortCircuit: chatBodyResponseSlots<'openaiResponsesCompact'>(),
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

    const restored = restoreCollaborationCompactionOutput(
      res.response.value,
      collaboration.targetNamespace,
      collaboration.names,
    );
    return restored === res.response.value
      ? res
      : { ...res, response: ok(restored) };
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
    needs: chatBodyResponseSlots<'openaiResponsesCompact'>(),
    provides: chatBodyResponseSlots<'openaiResponsesCompact'>(),
  },
  shortCircuit: chatBodyResponseSlots<'openaiResponsesCompact'>(),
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

    const restored = restoreCustomToolCompactionOutput(res.response.value, customTool.plan);
    return restored === res.response.value
      ? res
      : { ...res, response: ok(restored) };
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
  shortCircuit: chatBodyResponseSlots<'openaiResponsesCompact'>(),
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
