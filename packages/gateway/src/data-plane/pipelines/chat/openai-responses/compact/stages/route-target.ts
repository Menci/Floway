import type { GatewayServices } from '../../../../common/index.ts';
import {
  chatBodyResponseSlots,
  chatTranslatedResponseEdge,
} from '../../../common/index.ts';
import {
  restoreCollaborationCompactionOutput,
  rewriteCollaborationShimPayload,
} from '../../lib/collaboration-shim.ts';
import {
  lowerCompactInputShims,
  runDecryptCompactionOutput,
  runSimulatedCompaction,
  toCompactErrorOutcome,
} from '../../lib/compact.ts';
import {
  restoreCustomToolCompactionOutput,
  rewriteCustomToolShimPayload,
} from '../../lib/custom-tool-shim.ts';
import {
  disableOpenAIResponsesReasoningOnForcedToolChoice,
  normalizeOpenAIResponsesEmptyToolsToolChoice,
  openaiResponsesTarget,
  stripOpenAIResponsesPromptCacheKey,
} from '../../lib/shape.ts';
import { prepareHostedToolsRequest } from '../../stages/run-hosted-tools/index.ts';
import {
  defineBranch,
  ok,
  required,
  service,
  type Result,
} from '@floway-dev/pipeline';
import type {
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesCompactionResultEx,
} from '@floway-dev/protocols/openai-responses';
import {
  hasFlag,
  type HttpResponseHead,
  type HttpTransportFailure,
  type UpstreamModel,
} from '@floway-dev/upstream';

export const routeOpenAIResponsesCompactTargetStage = defineBranch({
  name: 'gateway:openai-responses-compact:route-target',
  services: service<GatewayServices>(),
  request: {
    model: required<UpstreamModel>(),
    payload: required<CanonicalOpenAIResponsesPayload>(),
  },
  shortCircuit: chatBodyResponseSlots<'openaiResponsesCompact'>(),
  to: {
    native: {
      request: {
        provides: { payload: required<CanonicalOpenAIResponsesPayload>() },
      },
      response: {
        needs: chatBodyResponseSlots<'openaiResponsesCompact'>(),
        provides: chatBodyResponseSlots<'openaiResponsesCompact'>(),
      },
    },
    generate: {
      request: {
        provides: { payload: required<CanonicalOpenAIResponsesPayload>() },
      },
      response: chatTranslatedResponseEdge<'openaiResponsesCompact', 'openaiResponses'>(),
    },
  },
  execute: async (req, scope) => {
    const prepared = lowerCompactInputShims(req.payload, req.model);
    if (!prepared.ok) {
      return prepared.outcome;
    }

    const normalizedPayload = prepared.payload;
    const targetApi = openaiResponsesTarget.pick(req.model.endpoints);
    const flagOn = hasFlag(req.model, 'openai-responses-compact-shim');
    const decryptFlagOn = hasFlag(req.model, 'openai-responses-compact-decrypt');
    const structurallyRequired = targetApi !== 'openaiResponses';

    if (flagOn || structurallyRequired) {
      const simulated = await runSimulatedCompaction({
        originalPayload: normalizedPayload,
        scope,
        runGenerate: payload => scope.to.generate({ ...req, payload }),
      });
      if (simulated.kind === 'error') {
        return toCompactErrorOutcome(simulated.outcome);
      }
      return {
        'outbound.http.head': simulated.head,
        ...(simulated.dialStartedAt !== undefined
          ? { 'outbound.http.dialStartedAt': simulated.dialStartedAt }
          : {}),
        response: ok(simulated.result),
      };
    }

    const collaboration = rewriteCollaborationShimPayload(normalizedPayload, req.model);
    if (collaboration.kind === 'error') {
      return collaboration.outcome;
    }
    let nativePayload = collaboration.kind === 'rewritten' ? collaboration.payload : normalizedPayload;

    const customTool = rewriteCustomToolShimPayload(nativePayload, req.model);
    if (customTool.kind === 'error') {
      return customTool.outcome;
    }
    if (customTool.kind === 'rewritten') nativePayload = customTool.payload;

    const hosted = await prepareHostedToolsRequest(nativePayload, req.model, scope);
    if (hosted.kind === 'error') {
      return hosted.outcome;
    }
    if (hosted.kind === 'active') nativePayload = hosted.payload;

    nativePayload = disableOpenAIResponsesReasoningOnForcedToolChoice(nativePayload, req.model.enabledFlags);
    nativePayload = normalizeOpenAIResponsesEmptyToolsToolChoice(nativePayload, req.model.enabledFlags);
    nativePayload = stripOpenAIResponsesPromptCacheKey(nativePayload, req.model.enabledFlags);

    const restoreNativeResult = (result: OpenAIResponsesCompactionResultEx): OpenAIResponsesCompactionResultEx => {
      const afterCustomTool = customTool.kind === 'rewritten'
        ? restoreCustomToolCompactionOutput(result, customTool.plan)
        : result;
      return collaboration.kind === 'rewritten'
        ? restoreCollaborationCompactionOutput(afterCustomTool, collaboration.targetNamespace, collaboration.names)
        : afterCustomTool;
    };

    if (!decryptFlagOn) {
      const res = await scope.to.native({
        ...req,
        payload: nativePayload,
      });
      if (!res.response.ok) return res;
      const value = res.response.value;
      const restored = restoreNativeResult(value);
      return restored === value
        ? res
        : { ...res, response: ok(restored) };
    }

    const nativeCall = scope.to.native({
      ...req,
      payload: nativePayload,
    });
    let nativeHead: Result<HttpResponseHead, HttpTransportFailure>;
    let nativeDialStartedAt: number | undefined;
    let nativeResult: OpenAIResponsesCompactionResultEx;
    try {
      const nativeRes = await nativeCall;
      if (!nativeRes.response.ok) {
        return {
          'outbound.http.head': nativeRes['outbound.http.head'],
          ...(nativeRes['outbound.http.dialStartedAt'] !== undefined
            ? { 'outbound.http.dialStartedAt': nativeRes['outbound.http.dialStartedAt'] }
            : {}),
          response: nativeRes.response,
        };
      }
      nativeHead = nativeRes['outbound.http.head'];
      nativeDialStartedAt = nativeRes['outbound.http.dialStartedAt'];
      nativeResult = restoreNativeResult(nativeRes.response.value);
    } finally {
      scope.cancel(nativeCall);
    }

    const decrypted = await runDecryptCompactionOutput({
      nativeResult,
      scope,
      runReplay: payload => scope.to.generate({ ...req, payload }),
    });
    if (decrypted.kind === 'error') {
      return toCompactErrorOutcome(decrypted.outcome);
    }
    return {
      'outbound.http.head': nativeHead,
      ...(nativeDialStartedAt !== undefined
        ? { 'outbound.http.dialStartedAt': nativeDialStartedAt }
        : {}),
      response: ok(decrypted.result),
    };
  },
});
