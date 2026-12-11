import {
  gatewayCoreResponseSlots,
  type GatewayServices,
  type UpstreamTranslationMeta,
} from '../../../../common/index.ts';
import {
  runDecryptCompactionOutput,
  runSimulatedCompaction,
  toCompactErrorOutcome,
} from '../../lib/compact.ts';
import { openaiResponsesTargetPicker } from '../../lib/shape.ts';
import {
  defineBranch,
  ok,
  optional,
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
  shortCircuit: {
    ...gatewayCoreResponseSlots<'openaiResponsesCompact'>(),
    upstreamTranslation: optional<UpstreamTranslationMeta>(),
  },
  to: {
    native: {
      response: {
        needs: gatewayCoreResponseSlots<'openaiResponsesCompact'>(),
        provides: gatewayCoreResponseSlots<'openaiResponsesCompact'>(),
      },
    },
    generate: {
      request: {
        provides: { payload: required<CanonicalOpenAIResponsesPayload>() },
      },
      response: {
        needs: {
          ...gatewayCoreResponseSlots<'openaiResponses'>(),
          upstreamTranslation: optional<UpstreamTranslationMeta>(),
        },
        provides: {
          ...gatewayCoreResponseSlots<'openaiResponsesCompact'>(),
          upstreamTranslation: optional<UpstreamTranslationMeta>(),
        },
      },
    },
  },
  execute: async (req, scope) => {
    const targetApi = openaiResponsesTargetPicker.pick(req.model.endpoints);
    const flagOn = hasFlag(req.model, 'openai-responses-compact-shim');
    const decryptFlagOn = hasFlag(req.model, 'openai-responses-compact-decrypt');
    const structurallyRequired = targetApi !== 'openaiResponses';

    if (flagOn || structurallyRequired) {
      const simulated = await runSimulatedCompaction({
        originalPayload: req.payload,
        scope,
        runGenerate: payload => scope.to.generate({ ...req, payload }),
      });
      if (simulated.kind === 'error') {
        return toCompactErrorOutcome(simulated.outcome);
      }
      return {
        'outbound.http.head': simulated.head,
        response: ok(simulated.result),
        ...(simulated.upstreamTranslation === undefined ? {} : { upstreamTranslation: simulated.upstreamTranslation }),
      };
    }

    if (!decryptFlagOn) {
      return await scope.to.native(req);
    }

    const nativeCall = scope.to.native(req);
    let nativeHead: Result<HttpResponseHead, HttpTransportFailure>;
    let nativeResult: OpenAIResponsesCompactionResultEx;
    try {
      const nativeRes = await nativeCall;
      if (!nativeRes.response.ok) {
        return {
          'outbound.http.head': nativeRes['outbound.http.head'],
          response: nativeRes.response,
        };
      }
      nativeHead = nativeRes['outbound.http.head'];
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
      response: ok(decrypted.result),
      ...(decrypted.upstreamTranslation === undefined ? {} : { upstreamTranslation: decrypted.upstreamTranslation }),
    };
  },
});
