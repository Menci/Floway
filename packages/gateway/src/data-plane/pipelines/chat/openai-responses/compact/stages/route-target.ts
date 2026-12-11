import type { GatewayServices } from '../../../../common/index.ts';
import { chatTranslatedResponseEdge } from '../../../common/index.ts';
import {
  lowerCompactInputShims,
  runDecryptCompactionOutput,
  runSimulatedCompaction,
  toCompactErrorOutcome,
} from '../../lib/compact.ts';
import { openaiResponsesTargetPicker } from '../../lib/shape.ts';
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
  operationResponseSlots,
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
  shortCircuit: operationResponseSlots<'openaiResponsesCompact'>(),
  to: {
    native: {
      request: {
        provides: { payload: required<CanonicalOpenAIResponsesPayload>() },
      },
      response: {
        needs: operationResponseSlots<'openaiResponsesCompact'>(),
        provides: operationResponseSlots<'openaiResponsesCompact'>(),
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
    const targetApi = openaiResponsesTargetPicker.pick(req.model.endpoints);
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

    if (!decryptFlagOn) {
      return await scope.to.native({
        ...req,
        payload: normalizedPayload,
      });
    }

    const nativeCall = scope.to.native({
      ...req,
      payload: normalizedPayload,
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
      nativeResult = nativeRes.response.value;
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
