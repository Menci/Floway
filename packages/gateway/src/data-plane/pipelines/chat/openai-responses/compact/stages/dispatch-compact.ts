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
} from '../../lib/compact.ts';
import {
  applyDisableReasoningOnForcedToolChoice,
  applyNormalizeEmptyToolsToolChoice,
  applyStripPromptCacheKey,
} from '../../lib/shape.ts';
import { openaiResponsesTarget } from '../../space.ts';
import { prepareHostedToolsRequest } from '../../stages/run-hosted-tools/index.ts';
import { err, required } from '@floway-dev/pipeline';
import type { OpenAIResponsesCompactionResultEx } from '@floway-dev/protocols/openai-responses';
import { hasFlag, upstreamOk, type HttpResponseHead } from '@floway-dev/upstream';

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
        provides: { response: required },
      },
    },
    generate: {
      space: gatewayCoreSpaces.openaiResponses,
      request: {
        provides: { payload: required },
      },
      response: {
        needs: CHAT_BODY_RESPONSE,
        provides: { response: required },
      },
    },
  },
  execute: async (req, scope) => {
    const prepared = lowerCompactInputShims(req.payload, req.model);
    if (!prepared.ok) {
      return { response: err(prepared.error) };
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
        return { response: err(simulated.error) };
      }
      return {
        response: upstreamOk(simulated.head, simulated.result, simulated.usageModelKey),
      };
    }

    const collaboration = rewriteCollaborationShimPayload(normalizedPayload, req.model);
    if (collaboration.kind === 'error') {
      return { response: err(collaboration.error) };
    }
    let nativePayload = collaboration.kind === 'rewritten' ? collaboration.payload : normalizedPayload;

    const hosted = await prepareHostedToolsRequest(nativePayload, req.model, scope);
    if (hosted.kind === 'error') {
      return { response: err(hosted.error) };
    }
    if (hosted.kind === 'active') nativePayload = hosted.payload;

    nativePayload = applyDisableReasoningOnForcedToolChoice(nativePayload, req.model.enabledFlags);
    nativePayload = applyNormalizeEmptyToolsToolChoice(nativePayload, req.model.enabledFlags);
    nativePayload = applyStripPromptCacheKey(nativePayload, req.model.enabledFlags);

    const restoreNativeResult = (result: OpenAIResponsesCompactionResultEx): OpenAIResponsesCompactionResultEx => (
      collaboration.kind === 'rewritten'
        ? restoreCollaborationCompactionOutput(result, collaboration.targetNamespace, collaboration.names)
        : result
    );

    if (!decryptFlagOn) {
      const res = await scope.to.native({
        ...req,
        payload: nativePayload,
      });
      if (!res.response.ok) return res;
      const { head, value, usageModelKey } = res.response.value;
      const restored = restoreNativeResult(value);
      return restored === value
        ? res
        : { ...res, response: upstreamOk(head, restored, usageModelKey) };
    }

    const nativeCall = scope.to.native({
      ...req,
      payload: nativePayload,
    });
    let nativeHead: HttpResponseHead;
    let nativeUsageModelKey: string | undefined;
    let nativeResult: OpenAIResponsesCompactionResultEx;
    try {
      const nativeRes = await nativeCall;
      if (!nativeRes.response.ok) {
        return { response: nativeRes.response };
      }
      nativeHead = nativeRes.response.value.head;
      nativeUsageModelKey = nativeRes.response.value.usageModelKey;
      nativeResult = restoreNativeResult(nativeRes.response.value.value);
    } finally {
      scope.cancel(nativeCall);
    }

    const decrypted = await runDecryptCompactionOutput({
      nativeResult,
      scope,
      runReplay: payload => scope.to.generate({ ...req, payload }),
    });
    if (decrypted.kind === 'error') {
      return { response: err(decrypted.error) };
    }
    return {
      response: upstreamOk(nativeHead, decrypted.result, nativeUsageModelKey),
    };
  },
});
