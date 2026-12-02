import type { ModelCandidate } from '../../../../models/resolution.ts';
import type {
  ChatTargetApi,
  GatewayAuth,
  SelectedCandidate,
} from '../../../common/facts.ts';
import type { GatewayServices } from '../../../common/services.ts';
import { chatOperationFacts } from '../facts.ts';
import { rewriteTranslatedUpstreamError, translateEventStream } from '../lib/translate.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required, type ProducerScope } from '@floway-dev/pipeline';
import type { TranslateInputError, TranslateTrip } from '@floway-dev/translate';
import type {
  ProtocolError,
  UpstreamOperation,
  UpstreamOutcome,
  UpstreamPayload,
  UpstreamStreamItem,
} from '@floway-dev/upstream';

export interface PairwiseTranslateStageOptions<
  SourceOp extends UpstreamOperation,
  TargetOp extends UpstreamOperation,
> {
  readonly sourceOp: SourceOp;
  readonly targetOp: TargetOp;
  readonly targetApi: ChatTargetApi;
  readonly translate: (
    payload: UpstreamPayload<SourceOp>,
    candidate: ModelCandidate,
    scope: ProducerScope<GatewayServices>,
  ) => Promise<
    | TranslateTrip<UpstreamPayload<TargetOp>, UpstreamStreamItem<SourceOp>, UpstreamStreamItem<TargetOp>>
    | TranslateInputError
  >;
  readonly onInputError: (error: TranslateInputError) => ProtocolError;
}

export const createPairwiseTranslateStage = <
  SourceOp extends UpstreamOperation,
  TargetOp extends UpstreamOperation,
>(
  options: PairwiseTranslateStageOptions<SourceOp, TargetOp>,
) => chatOperationFacts<SourceOp>().defineStage({
  name: `translate:${options.sourceOp}->${options.targetOp}`,
  request: {
    needs: {
      'http.headers': required<HttpHeaders>(),
      auth: required<GatewayAuth>(),
      requestedModel: required<string>(),
      candidate: required<ModelCandidate>(),
      payload: required<UpstreamPayload<SourceOp>>(),
    },
  },
  into: {
    target: {
      target: chatOperationFacts<TargetOp>(),
      request: {
        provides: {
          payload: required<UpstreamPayload<TargetOp>>(),
          targetApi: required<ChatTargetApi>(),
        },
      },
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<TargetOp>>(),
          selectedCandidate: optional<SelectedCandidate>(),
        },
        provides: {
          outcome: required<UpstreamOutcome<SourceOp>>(),
          selectedCandidate: required<SelectedCandidate>(),
        },
      },
    },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<SourceOp>>(),
    },
  },
  execute: async (facts, scope) => {
    const trip = await options.translate(facts.payload, facts.candidate, scope);
    if (trip.type === 'input-error') {
      const outcome: UpstreamOutcome<SourceOp> = { kind: 'error', error: options.onInputError(trip) };
      return {
        http: null,
        outcome,
      };
    }

    const back = await scope.into.target({
      ...facts,
      payload: trip.target,
      targetApi: options.targetApi,
    });

    const selectedCandidate: SelectedCandidate = {
      upstream: back.selectedCandidate?.upstream ?? facts.candidate.upstream,
      model: back.selectedCandidate?.model ?? facts.candidate.model,
      targetApi: back.selectedCandidate?.targetApi ?? options.targetApi,
      ...(back.selectedCandidate?.rules !== undefined
        ? { rules: back.selectedCandidate.rules }
        : facts.candidate.rules !== undefined ? { rules: facts.candidate.rules } : {}),
    };

    if (back.outcome.kind === 'stream') {
      const outcome: UpstreamOutcome<SourceOp> = {
        kind: 'stream',
        stream: translateEventStream(back.outcome.stream, scope, trip.events),
      };
      return {
        ...back,
        outcome,
        selectedCandidate,
      };
    }

    if (back.outcome.kind === 'error') {
      const outcome: UpstreamOutcome<SourceOp> = {
        kind: 'error',
        error: rewriteTranslatedUpstreamError(back.outcome.error, back.http, trip.error),
      };
      return {
        ...back,
        outcome,
        selectedCandidate,
      };
    }

    throw new Error(`Unexpected scalar result from streaming translation target ${options.targetOp}`);
  },
});
