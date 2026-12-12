import type { GatewayServices } from '../../../../common/index.ts';
import type { UpstreamTranslationMeta } from '../../../common/index.ts';
import {
  runDecryptCompactionOutput,
  runSimulatedCompaction,
} from '../../lib/compact.ts';
import { openaiResponsesTargetPicker } from '../../lib/shape.ts';
import {
  defineBranch,
  optional,
  required,
  service,
} from '@floway-dev/pipeline';
import type {
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesCompactionResultEx,
} from '@floway-dev/protocols/openai-responses';
import {
  hasFlag,
  operationOk,
  type HttpResponseHead,
  type ProtocolOperationResult,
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
    response: required<ProtocolOperationResult<'openaiResponsesCompact'>>(),
    upstreamTranslation: optional<UpstreamTranslationMeta>(),
  },
  to: {
    native: {
      response: {
        needs: { response: required<ProtocolOperationResult<'openaiResponsesCompact'>>() },
        provides: { response: required<ProtocolOperationResult<'openaiResponsesCompact'>>() },
      },
    },
    generate: {
      request: {
        provides: { payload: required<CanonicalOpenAIResponsesPayload>() },
      },
      response: {
        needs: {
          response: required<ProtocolOperationResult<'openaiResponses'>>(),
          upstreamTranslation: optional<UpstreamTranslationMeta>(),
        },
        provides: {
          response: required<ProtocolOperationResult<'openaiResponsesCompact'>>(),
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
        return simulated.outcome;
      }
      return {
        response: operationOk(simulated.head, simulated.result),
        ...(simulated.upstreamTranslation === undefined ? {} : { upstreamTranslation: simulated.upstreamTranslation }),
      };
    }

    if (!decryptFlagOn) {
      return await scope.to.native(req);
    }

    const nativeCall = scope.to.native(req);
    let nativeHead: HttpResponseHead;
    let nativeResult: OpenAIResponsesCompactionResultEx;
    try {
      const nativeRes = await nativeCall;
      if (!nativeRes.response.ok) {
        return {
          response: nativeRes.response,
        };
      }
      nativeHead = nativeRes.response.value.head;
      nativeResult = nativeRes.response.value.body;
    } finally {
      scope.cancel(nativeCall);
    }

    const decrypted = await runDecryptCompactionOutput({
      nativeResult,
      scope,
      runReplay: payload => scope.to.generate({ ...req, payload }),
    });
    if (decrypted.kind === 'error') {
      return decrypted.outcome;
    }
    return {
      response: operationOk(nativeHead, decrypted.result),
      ...(decrypted.upstreamTranslation === undefined ? {} : { upstreamTranslation: decrypted.upstreamTranslation }),
    };
  },
});
