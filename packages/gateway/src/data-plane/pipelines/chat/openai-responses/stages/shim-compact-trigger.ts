import { gatewayCoreSpaces } from '../../../common/space.ts';
import { CHAT_BODY_RESPONSE } from '../../common/space.ts';
import {
  collectSummaryTurnFromStream,
  containsCompactionTrigger,
  expandShimCompactionItems,
  runDecryptCompactionOutput,
  runSimulatedCompaction,
  syntheticStreamFromResult,
} from '../lib/compact.ts';
import { openaiResponsesTarget } from '../space.ts';
import { carryResources, ok, required, type Result } from '@floway-dev/pipeline';
import type { OpenAIResponsesResultEx } from '@floway-dev/protocols/openai-responses';
import {
  hasFlag,
  type HttpResponseHead,
  type HttpTransportFailure,
} from '@floway-dev/upstream';

// Mounted inside `openaiResponsesBody`: unconditionally expands portable
// gateway-owned compaction containers, and handles `compaction_trigger`
// RemoteCompactionV2 turns when the compact shim or compact-decrypt is active.
export const compactTriggerShimStage = gatewayCoreSpaces.openaiResponses.stage.step({
  name: 'gateway:openai-responses:shim-compact-trigger',
  request: {
    needs: {
      model: required,
      payload: required,
    },
    provides: {
      payload: required,
    },
  },
  response: {
    needs: CHAT_BODY_RESPONSE,
    provides: CHAT_BODY_RESPONSE,
  },
  shortCircuit: CHAT_BODY_RESPONSE,
  execute: async (req, scope) => {
    const expanded = expandShimCompactionItems(req.payload);
    const expandedReq = expanded === req.payload ? req : { ...req, payload: expanded };

    if (!containsCompactionTrigger(expanded.input)) {
      return await scope.next(expandedReq);
    }

    const targetApi = openaiResponsesTarget.pick(req.model.endpoints);
    const flagOn = hasFlag(req.model, 'openai-responses-compact-shim');
    const decryptFlagOn = hasFlag(req.model, 'openai-responses-compact-decrypt');
    const structurallyRequired = targetApi !== 'openaiResponses';

    if (flagOn || structurallyRequired) {
      const simulated = await runSimulatedCompaction({
        originalPayload: expanded,
        scope,
        runGenerate: payload => scope.next({ ...expandedReq, payload }),
      });
      if (simulated.kind === 'error') {
        return simulated.outcome;
      }
      const stream = syntheticStreamFromResult(scope, simulated.result);
      return {
        'outbound.http.head': simulated.head,
        ...(simulated.dialStartedAt !== undefined
          ? { 'outbound.http.dialStartedAt': simulated.dialStartedAt }
          : {}),
        response: carryResources(ok(stream), stream),
      };
    }

    if (!decryptFlagOn) {
      return await scope.next(expandedReq);
    }

    const nativeCall = scope.next(expandedReq);
    let nativeHead: Result<HttpResponseHead, HttpTransportFailure>;
    let nativeDialStartedAt: number | undefined;
    let nativeResponse: OpenAIResponsesResultEx;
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
      nativeResponse = await collectSummaryTurnFromStream(scope, nativeRes.response.value).then(t => t.response);
    } finally {
      scope.cancel(nativeCall);
    }

    const decrypted = await runDecryptCompactionOutput({
      nativeResult: nativeResponse,
      scope,
      runReplay: payload => scope.next({ ...expandedReq, payload }),
    });
    if (decrypted.kind === 'error') {
      return decrypted.outcome;
    }
    const stream = syntheticStreamFromResult(scope, decrypted.result);
    return {
      'outbound.http.head': nativeHead,
      ...(nativeDialStartedAt !== undefined
        ? { 'outbound.http.dialStartedAt': nativeDialStartedAt }
        : {}),
      response: carryResources(ok(stream), stream),
    };
  },
});
