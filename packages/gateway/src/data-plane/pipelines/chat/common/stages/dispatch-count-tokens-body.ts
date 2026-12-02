import type { ModelCandidate } from '../../../../models/resolution.ts';
import type {
  ChatTargetApi,
  GatewayAuth,
  SelectedCandidate,
} from '../../../common/facts.ts';
import {
  chatOperationFacts,
  type ChatCountTokensOp,
} from '../facts.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import type { UpstreamOutcome, UpstreamPayload } from '@floway-dev/upstream';

export interface CreateChatCountTokensBodyDispatchStageOptions<
  SourceOp extends ChatCountTokensOp,
  TranslatedTarget extends ChatTargetApi,
> {
  readonly name: string;
  readonly sourceOp: SourceOp;
  readonly nativeTarget: ChatTargetApi;
  readonly translatedTarget: TranslatedTarget;
  readonly pickTarget?: (endpoints: ModelCandidate['model']['endpoints']) => ChatTargetApi;
}

export const createChatCountTokensBodyDispatchStage = <
  SourceOp extends ChatCountTokensOp,
  TranslatedTarget extends ChatTargetApi,
>(
  options: CreateChatCountTokensBodyDispatchStageOptions<SourceOp, TranslatedTarget>,
) => chatOperationFacts<SourceOp>().defineStage({
  name: options.name,
  request: {
    needs: {
      'http.headers': required<HttpHeaders>(),
      auth: required<GatewayAuth>(),
      requestedModel: required<string>(),
      candidate: required<ModelCandidate>(),
      payload: required<UpstreamPayload<SourceOp>>(),
      targetApi: optional<ChatTargetApi>(),
    },
  },
  into: {
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<SourceOp>>(),
        selectedCandidate: optional<SelectedCandidate>(),
      },
      provides: {
        selectedCandidate: optional<SelectedCandidate>(),
      },
    },
  },
  execute: async (facts, scope) => {
    const targetApi = facts.targetApi ?? options.pickTarget?.(facts.candidate.model.endpoints);
    if (targetApi === undefined) {
      throw new Error(`${options.name} invoked without targetApi`);
    }

    if (targetApi === options.nativeTarget) {
      const nativeTarget = scope.into.native;
      if (nativeTarget === undefined) {
        throw new Error(`${options.name} missing 'native' target`);
      }
      const back = await nativeTarget(facts);
      const selectedCandidate: SelectedCandidate = {
        upstream: back.selectedCandidate?.upstream ?? facts.candidate.upstream,
        model: back.selectedCandidate?.model ?? facts.candidate.model,
        targetApi: options.nativeTarget,
        ...(facts.candidate.rules !== undefined ? { rules: facts.candidate.rules } : {}),
      };
      return {
        ...back,
        selectedCandidate,
      };
    }

    if (targetApi === options.translatedTarget) {
      const edge = scope.into[options.translatedTarget];
      if (edge === undefined) {
        throw new Error(`${options.name} missing target '${options.translatedTarget}'`);
      }
      return await edge(facts);
    }

    throw new Error(`${options.sourceOp} cannot dispatch to targetApi '${targetApi}'`);
  },
});
