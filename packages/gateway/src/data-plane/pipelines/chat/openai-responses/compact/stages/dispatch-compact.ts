import { gatewayCoreSpaces } from '../../../../common/space.ts';
import { CHAT_BODY_REQUEST, CHAT_BODY_RESPONSE } from '../../../common/space.ts';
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
  applyDisableReasoningOnForcedToolChoice,
  applyNormalizeEmptyToolsToolChoice,
  applyStripPromptCacheKey,
} from '../../lib/shape.ts';
import { openaiResponsesTarget } from '../../space.ts';
import { prepareHostedToolsRequest } from '../../stages/run-hosted-tools/index.ts';
import { ok, required, type Result } from '@floway-dev/pipeline';
import type { OpenAIResponsesCompactionResultEx } from '@floway-dev/protocols/openai-responses';
import {
  hasFlag,
  type HttpResponseHead,
  type HttpTransportFailure,
} from '@floway-dev/upstream';

export const dispatchCompactStage = gatewayCoreSpaces.openaiResponsesCompact.stage.branch({
  name: 'gateway:openai-responses-compact:dispatch-compact',
  request: CHAT_BODY_REQUEST,
  shortCircuit: CHAT_BODY_RESPONSE,
  to: {
    native: {
      request: {
        provides: { payload: required },
      },
      response: {
        needs: CHAT_BODY_RESPONSE,
        provides: CHAT_BODY_RESPONSE,
      },
    },
    generate: {
      space: gatewayCoreSpaces.openaiResponses,
      request: {
        provides: { payload: required },
      },
      response: {
        needs: CHAT_BODY_RESPONSE,
        provides: CHAT_BODY_RESPONSE,
      },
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

    nativePayload = applyDisableReasoningOnForcedToolChoice(nativePayload, req.model.enabledFlags);
    nativePayload = applyNormalizeEmptyToolsToolChoice(nativePayload, req.model.enabledFlags);
    nativePayload = applyStripPromptCacheKey(nativePayload, req.model.enabledFlags);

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
