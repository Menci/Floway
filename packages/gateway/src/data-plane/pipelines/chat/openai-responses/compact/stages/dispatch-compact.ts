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
import { err, ok, required } from '@floway-dev/pipeline';
import type {
  CanonicalOpenAIResponsesCompactPayload,
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesCompactionResultEx,
  OpenAIResponsesOutputItemEx,
} from '@floway-dev/protocols/openai-responses';
import { hasFlag, type HttpResponseHead } from '@floway-dev/upstream';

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
    const prepared = lowerCompactInputShims(
      req.payload as unknown as CanonicalOpenAIResponsesPayload,
      req.model,
    );
    if (!prepared.ok) {
      return { 'http.head': null, response: err(prepared.error) };
    }

    const normalizedPayload: CanonicalOpenAIResponsesPayload = {
      ...prepared.payload,
      model: req.model.id,
    };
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
        return { 'http.head': simulated.head, response: err(simulated.error) };
      }
      return {
        'http.head': simulated.head,
        response: ok(simulated.result as unknown as OpenAIResponsesCompactionResultEx),
      };
    }

    const collaboration = rewriteCollaborationShimPayload(normalizedPayload, req.model);
    if (collaboration.kind === 'error') {
      return { 'http.head': null, response: err(collaboration.error) };
    }
    let nativePayload = collaboration.kind === 'rewritten' ? collaboration.payload : normalizedPayload;

    const hosted = await prepareHostedToolsRequest(nativePayload, req.model, scope);
    if (hosted.kind === 'error') {
      return { 'http.head': null, response: err(hosted.error) };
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
        payload: nativePayload as CanonicalOpenAIResponsesCompactPayload,
      });
      if (!res.response.ok) return res;
      const restored = restoreNativeResult(res.response.value);
      return restored === res.response.value
        ? res
        : { ...res, response: ok(restored) };
    }

    const nativeCall = scope.to.native({
      ...req,
      payload: nativePayload as CanonicalOpenAIResponsesCompactPayload,
    });
    let nativeHead: HttpResponseHead | null;
    let nativeResult: OpenAIResponsesCompactionResultEx;
    try {
      const nativeRes = await nativeCall;
      if (!nativeRes.response.ok) {
        return { 'http.head': nativeRes['http.head'], response: nativeRes.response };
      }
      nativeHead = nativeRes['http.head'];
      nativeResult = restoreNativeResult(nativeRes.response.value);
    } finally {
      scope.cancel(nativeCall);
    }

    const decrypted = await runDecryptCompactionOutput({
      originalModel: normalizedPayload.model,
      nativeResult: nativeResult as OpenAIResponsesCompactionResultEx & {
        readonly output: readonly OpenAIResponsesOutputItemEx[];
      },
      scope,
      runReplay: payload => scope.to.generate({ ...req, payload }),
    });
    if (decrypted.kind === 'error') {
      return { 'http.head': decrypted.head, response: err(decrypted.error) };
    }
    return {
      'http.head': nativeHead,
      response: ok(decrypted.result),
    };
  },
});
