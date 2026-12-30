import type { UpstreamTranslationMeta } from '../../../common/index.ts';
import {
  collectOpenAIResponsesStreamToResult,
  containsCompactionTrigger,
  expandShimCompactionItems,
  runDecryptCompactionOutput,
  runSimulatedCompaction,
  syntheticStreamFromResult,
} from '../lib/compact.ts';
import { openaiResponsesTargetPicker } from '../lib/shape.ts';
import type { TextValue } from '@floway-dev/json-shared';
import {
  defineStep,
  optional,
  required,
} from '@floway-dev/pipeline';
import type {
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesResultEx,
} from '@floway-dev/protocols/openai-responses';
import {
  operationOk,
  type HttpResponseHead,
  type OpenAIResponsesAction,
  type ProtocolOperationResult,
  type UpstreamModel,
} from '@floway-dev/upstream';

const compactResponseSlots = () => ({
  response: required<ProtocolOperationResult<'openaiResponses'>>(),
  upstreamTranslation: optional<UpstreamTranslationMeta>(),
});

// Unconditionally expands portable gateway-owned compaction containers, and
// handles both `/responses/compact` (`action === 'compact'`) and
// `compaction_trigger` RemoteCompactionV2 turns when the compact shim or
// compact-decrypt is active.
export const shimOpenAIResponsesCompactStage = defineStep({
  name: 'gateway:openai-responses:shim-compact',
  request: {
    needs: {
      model: required<UpstreamModel>(),
      payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
      action: required<OpenAIResponsesAction>(),
    },
    provides: {
      payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
      action: required<OpenAIResponsesAction>(),
    },
  },
  response: {
    needs: compactResponseSlots(),
    provides: compactResponseSlots(),
  },
  shortCircuit: compactResponseSlots(),
  execute: async (req, scope) => {
    const expanded = expandShimCompactionItems(req.payload);
    const expandedReq = expanded === req.payload ? req : { ...req, payload: expanded };

    const callerIsCompact = req.action === 'compact';
    if (!callerIsCompact && !containsCompactionTrigger(expanded.input)) {
      return await scope.next(expandedReq);
    }

    const targetApi = openaiResponsesTargetPicker.pick(req.model.endpoints);
    const compaction = targetApi !== 'openaiResponses'
      ? 'shim'
      : req.model.options.openaiResponsesCompaction;

    if (compaction === 'shim') {
      const simulated = await runSimulatedCompaction({
        originalPayload: expanded,
        scope,
        runGenerate: payload => scope.next({
          ...expandedReq,
          payload,
          action: 'generate',
        }),
      });
      if (simulated.kind === 'error') {
        return simulated.outcome;
      }
      const stream = syntheticStreamFromResult(scope, simulated.result);
      return {
        response: operationOk(simulated.head, stream),
        ...(simulated.upstreamTranslation === undefined ? {} : { upstreamTranslation: simulated.upstreamTranslation }),
      };
    }

    if (compaction === 'native') {
      return await scope.next(expandedReq);
    }

    const nativeCall = scope.next(expandedReq);
    let nativeHead: HttpResponseHead;
    let nativeResponse: OpenAIResponsesResultEx;
    try {
      const nativeRes = await nativeCall;
      if (!nativeRes.response.ok) {
        return {
          response: nativeRes.response,
          ...(nativeRes.upstreamTranslation === undefined ? {} : { upstreamTranslation: nativeRes.upstreamTranslation }),
        };
      }
      nativeHead = nativeRes.response.value.head;
      const collected = await collectOpenAIResponsesStreamToResult(scope, nativeRes.response.value.body);
      if (!collected.ok) {
        return {
          response: collected,
          ...(nativeRes.upstreamTranslation === undefined ? {} : { upstreamTranslation: nativeRes.upstreamTranslation }),
        };
      }
      nativeResponse = collected.value;
    } finally {
      scope.cancel(nativeCall);
    }

    const decrypted = await runDecryptCompactionOutput({
      nativeResult: nativeResponse,
      scope,
      runReplay: payload => scope.next({
        ...expandedReq,
        payload,
        action: 'generate',
      }),
    });
    if (decrypted.kind === 'error') {
      return decrypted.outcome;
    }
    const stream = syntheticStreamFromResult(
      scope,
      decrypted.result,
      callerIsCompact ? 'response.completed' : undefined,
    );
    return {
      response: operationOk(nativeHead, stream),
      ...(decrypted.upstreamTranslation === undefined ? {} : { upstreamTranslation: decrypted.upstreamTranslation }),
    };
  },
});
