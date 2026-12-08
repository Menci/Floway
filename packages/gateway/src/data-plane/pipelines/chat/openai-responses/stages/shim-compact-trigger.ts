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
import { err, ok, required } from '@floway-dev/pipeline';
import type { OpenAIResponsesResultEx } from '@floway-dev/protocols/openai-responses';
import { hasFlag, type HttpResponseHead } from '@floway-dev/upstream';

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
      'http.head': required,
      response: required,
    },
    provides: {
      response: required,
    },
  },
  shortCircuit: {
    'http.head': required,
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
          'http.head': simulated.head,
          response: err(simulated.error),
        };
      }
      return {
        'http.head': simulated.head,
        response: ok(syntheticStreamFromResult(scope, simulated.result)),
      };
    }

    if (!decryptFlagOn) {
      return await scope.next(expandedReq);
    }

    const nativeCall = scope.next(expandedReq);
    let nativeHead: HttpResponseHead | null;
    let nativeResponse: OpenAIResponsesResultEx;
    try {
      const nativeRes = await nativeCall;
      if (!nativeRes.response.ok) {
        return { 'http.head': nativeRes['http.head'], response: nativeRes.response };
      }
      nativeHead = nativeRes['http.head'];
      nativeResponse = await collectSummaryTurnFromStream(scope, nativeRes.response.value).then(t => t.response);
    } finally {
      scope.cancel(nativeCall);
    }

    const decrypted = await runDecryptCompactionOutput({
      originalModel: expanded.model,
      nativeResult: nativeResponse,
      scope,
      runReplay: payload => scope.next({ ...expandedReq, payload }),
    });
    if (decrypted.kind === 'error') {
      return { 'http.head': decrypted.head, response: err(decrypted.error) };
    }
    return {
      'http.head': nativeHead,
      response: ok(syntheticStreamFromResult(scope, decrypted.result)),
    };
  },
});
