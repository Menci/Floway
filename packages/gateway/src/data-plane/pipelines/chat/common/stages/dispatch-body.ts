import type { ModelCandidate } from '../../../../models/resolution.ts';
import type {
  ChatTargetApi,
  GatewayAuth,
  SelectedCandidate,
  UsageEntry,
} from '../../../common/facts.ts';
import { chatOperationFacts } from '../facts.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Deferred } from '@floway-dev/pipeline';
import type { UpstreamOutcome, UpstreamPayload } from '@floway-dev/upstream';

export interface CreateChatBodyDispatchStageOptions<SourceOp extends ChatTargetApi> {
  readonly name: string;
  readonly sourceOp: SourceOp;
  readonly pickTarget?: (endpoints: ModelCandidate['model']['endpoints']) => ChatTargetApi;
}

export const createChatBodyDispatchStage = <SourceOp extends ChatTargetApi>(
  options: CreateChatBodyDispatchStageOptions<SourceOp>,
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
        usage: optional<Deferred<readonly UsageEntry[]>>(),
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

    if (targetApi === options.sourceOp) {
      const nativeTarget = scope.into.native;
      if (nativeTarget === undefined) {
        throw new Error(`${options.name} missing 'native' target`);
      }
      const back = await nativeTarget(facts);
      const selectedCandidate: SelectedCandidate = {
        upstream: back.selectedCandidate?.upstream ?? facts.candidate.upstream,
        model: back.selectedCandidate?.model ?? facts.candidate.model,
        targetApi: options.sourceOp,
        ...(facts.candidate.rules !== undefined ? { rules: facts.candidate.rules } : {}),
      };
      return {
        ...back,
        selectedCandidate,
      };
    }

    const translatedTarget = scope.into[targetApi];
    if (translatedTarget === undefined) {
      throw new Error(`${options.name} missing target '${targetApi}'`);
    }
    return await translatedTarget(facts);
  },
});
