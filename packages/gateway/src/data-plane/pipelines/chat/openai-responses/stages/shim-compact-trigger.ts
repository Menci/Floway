import {
  gatewayCoreResponseSlots,
  type UpstreamTranslationMeta,
} from '../../../common/index.ts';
import {
  collectSummaryTurnFromStream,
  containsCompactionTrigger,
  expandShimCompactionItems,
  runDecryptCompactionOutput,
  runSimulatedCompaction,
  syntheticStreamFromResult,
} from '../lib/compact.ts';
import { openaiResponsesTargetPicker } from '../lib/shape.ts';
import {
  carryResources,
  defineStep,
  ok,
  optional,
  required,
  type Result,
} from '@floway-dev/pipeline';
import type {
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesResultEx,
} from '@floway-dev/protocols/openai-responses';
import {
  hasFlag,
  type HttpResponseHead,
  type HttpTransportFailure,
  type UpstreamModel,
} from '@floway-dev/upstream';

const compactTriggerResponseSlots = () => ({
  ...gatewayCoreResponseSlots<'openaiResponses'>(),
  upstreamTranslation: optional<UpstreamTranslationMeta>(),
});

// Unconditionally expands portable gateway-owned compaction containers, and
// handles `compaction_trigger` RemoteCompactionV2 turns when the compact shim
// or compact-decrypt is active.
export const shimOpenAIResponsesCompactTriggerStage = defineStep({
  name: 'gateway:openai-responses:shim-compact-trigger',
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
    needs: compactTriggerResponseSlots(),
    provides: compactTriggerResponseSlots(),
  },
  shortCircuit: compactTriggerResponseSlots(),
  execute: async (req, scope) => {
    const expanded = expandShimCompactionItems(req.payload);
    const expandedReq = expanded === req.payload ? req : { ...req, payload: expanded };

    if (!containsCompactionTrigger(expanded.input)) {
      return await scope.next(expandedReq);
    }

    const targetApi = openaiResponsesTargetPicker.pick(req.model.endpoints);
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
        response: carryResources(ok(stream), stream),
        ...(simulated.upstreamTranslation === undefined ? {} : { upstreamTranslation: simulated.upstreamTranslation }),
      };
    }

    if (!decryptFlagOn) {
      return await scope.next(expandedReq);
    }

    const nativeCall = scope.next(expandedReq);
    let nativeHead: Result<HttpResponseHead, HttpTransportFailure>;
    let nativeResponse: OpenAIResponsesResultEx;
    try {
      const nativeRes = await nativeCall;
      if (!nativeRes.response.ok) {
        return {
          'outbound.http.head': nativeRes['outbound.http.head'],
          response: nativeRes.response,
          ...(nativeRes.upstreamTranslation === undefined ? {} : { upstreamTranslation: nativeRes.upstreamTranslation }),
        };
      }
      nativeHead = nativeRes['outbound.http.head'];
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
      response: carryResources(ok(stream), stream),
      ...(decrypted.upstreamTranslation === undefined ? {} : { upstreamTranslation: decrypted.upstreamTranslation }),
    };
  },
});
