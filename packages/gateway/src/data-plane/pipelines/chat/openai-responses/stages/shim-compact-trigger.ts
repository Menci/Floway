import { gatewayCoreSpaces } from '../../../common/space.ts';
import {
  collectSummaryTurnFromStream,
  containsCompactionTrigger,
  expandShimCompactionItems,
  runDecryptCompactionOutput,
  runSimulatedCompaction,
  syntheticStreamFromResult,
} from '../lib/compact.ts';
import { openaiResponsesTarget } from '../space.ts';
import { err, required } from '@floway-dev/pipeline';
import type { OpenAIResponsesResultEx } from '@floway-dev/protocols/openai-responses';
import { hasFlag, upstreamOk, type HttpResponseHead } from '@floway-dev/upstream';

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
    needs: {
      response: required,
    },
    provides: {
      response: required,
    },
  },
  shortCircuit: {
    response: required,
  },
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
        return {
          response: err(simulated.error),
        };
      }
      return {
        response: upstreamOk(
          simulated.head,
          syntheticStreamFromResult(scope, simulated.result),
          simulated.usageModelKey,
        ),
      };
    }

    if (!decryptFlagOn) {
      return await scope.next(expandedReq);
    }

    const nativeCall = scope.next(expandedReq);
    let nativeHead: HttpResponseHead;
    let nativeUsageModelKey: string | undefined;
    let nativeResponse: OpenAIResponsesResultEx;
    try {
      const nativeRes = await nativeCall;
      if (!nativeRes.response.ok) {
        return { response: nativeRes.response };
      }
      nativeHead = nativeRes.response.value.head;
      nativeUsageModelKey = nativeRes.response.value.usageModelKey;
      nativeResponse = await collectSummaryTurnFromStream(scope, nativeRes.response.value.value).then(t => t.response);
    } finally {
      scope.cancel(nativeCall);
    }

    const decrypted = await runDecryptCompactionOutput({
      nativeResult: nativeResponse,
      scope,
      runReplay: payload => scope.next({ ...expandedReq, payload }),
    });
    if (decrypted.kind === 'error') {
      return { response: err(decrypted.error) };
    }
    return {
      response: upstreamOk(
        nativeHead,
        syntheticStreamFromResult(scope, decrypted.result),
        nativeUsageModelKey,
      ),
    };
  },
});
