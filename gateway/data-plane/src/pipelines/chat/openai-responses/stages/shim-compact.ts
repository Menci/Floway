import type { GatewayServices } from '../../../common/index.ts';
import type { UpstreamTranslationMeta } from '../../common/index.ts';
import {
  collectOpenAIResponsesStreamToResult,
  containsCompactionTrigger,
  expandShimCompactionItems,
  runDecryptCompactionOutput,
  runSimulatedCompaction,
  syntheticStreamFromResult,
} from '../lib/compact.ts';
import { openaiResponsesTargetPicker } from '../lib/shape.ts';
import {
  defineStep,
  optional,
  required,
  service,
} from '@floway-dev/pipeline';
import type { TextValue } from '@floway-dev/protocols/common';
import type {
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesResultEx,
} from '@floway-dev/protocols/openai-responses';
import {
  operationOk,
  type HttpResponseHead,
  type OpenAIResponsesAction,
  type OpenAIResponsesUpstreamLinkTarget,
  type ProtocolOperationResult,
  type UpstreamModel,
} from '@floway-dev/upstream';

const compactResponseSlots = () => ({
  response: required<ProtocolOperationResult<'openaiResponses'>>(),
  upstreamTranslation: optional<UpstreamTranslationMeta>(),
  'openaiResponses.stateful.linkTarget': optional<OpenAIResponsesUpstreamLinkTarget>(),
});

// Unconditionally expands portable gateway-owned compaction containers, and
// handles both `/responses/compact` (`action === 'compact'`) and
// `compaction_trigger` RemoteCompactionV2 turns when the compact shim or
// compact-decrypt is active.
export const shimOpenAIResponsesCompactStage = defineStep({
  name: 'gateway:openai-responses:shim-compact',
  services: service<GatewayServices>(),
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
    consumes: ['openaiResponses.stateful.linkTarget'],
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
      // Simulated compaction synthesizes a local container item that does not
      // exist on the upstream response, so the return value omits
      // `'openaiResponses.stateful.linkTarget'` rather than linking follow-ups
      // to diverged upstream state.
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

    // Compact-decrypt rewrites the native encrypted compaction output into
    // locally replayed canonical items, so upstream state no longer matches
    // downstream history and the return value omits
    // `'openaiResponses.stateful.linkTarget'` (whereas `compaction === 'native'`
    // passes the upstream response and link target through unchanged).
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
      nativeResponse = await collectOpenAIResponsesStreamToResult(scope, nativeRes.response.value.body);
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
