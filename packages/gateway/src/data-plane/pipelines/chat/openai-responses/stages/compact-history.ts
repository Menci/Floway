import type { UsageObservation } from '../../../common/facts.ts';
import type { GatewayServices } from '../../../common/services.ts';
import { chatFactsFor } from '../../common/facts.ts';
import {
  collectOpenAIResponsesCompactionTurn,
  containsCompactionTrigger,
  createCompactionTurnTracker,
  decryptOpenAIResponsesCompaction,
  expandShimCompactionItems,
  simulateOpenAIResponsesCompaction,
  type CompactionScope,
  type OpenAIResponsesCompactionTurn,
} from '../lib/compaction.ts';
import { syntheticEventsFromResult } from '../lib/items/output.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Deferred, type Result, type StageScope } from '@floway-dev/pipeline';
import type {
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesResultEx,
  OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import type {
  ChatTargetApi,
  ProtocolStreamError,
  UpstreamModelSnapshot,
  UpstreamOutcome,
} from '@floway-dev/upstream';

const { defineStage } = chatFactsFor<'openaiResponses'>();

type CompactHistoryAnswer = {
  readonly http: HttpResponseFact | null;
  readonly outcome: UpstreamOutcome<'openaiResponses'>;
  readonly usage?: Deferred<UsageObservation>;
};

type CompactHistoryBaseFacts = {
  readonly model: UpstreamModelSnapshot;
  readonly target: ChatTargetApi;
};

type CompactionGenerator<Answer extends CompactHistoryAnswer> = (
  request: CanonicalOpenAIResponsesPayload,
) => Promise<OpenAIResponsesCompactionTurn<Answer, OpenAIResponsesResultEx>>;

const streamFromCompactionResult = (
  scope: Pick<StageScope<GatewayServices>, 'createStream'>,
  result: OpenAIResponsesResultEx,
) => scope.createStream(
  async function* (): AsyncGenerator<Result<OpenAIResponsesStreamEventEx, ProtocolStreamError>> {
    for await (const frame of syntheticEventsFromResult(result)) {
      if (frame.type === 'event') yield { ok: true, value: frame.event };
    }
  },
);

const awaitCompactionTurn = async <Answer extends CompactHistoryAnswer>(
  call: Promise<Answer>,
  scope: Pick<StageScope<GatewayServices>, 'read' | 'signal' | 'services'>,
) => {
  const answer = await call;
  return await collectOpenAIResponsesCompactionTurn(call, answer, scope);
};

const createCompactionGenerator = <
  BaseFacts extends CompactHistoryBaseFacts,
  Answer extends CompactHistoryAnswer,
>(
  baseFacts: BaseFacts,
  scope: Pick<StageScope<GatewayServices>, 'read' | 'signal' | 'services'> & {
    next(facts: BaseFacts & { readonly payload: CanonicalOpenAIResponsesPayload }): Promise<Answer>;
  },
): CompactionGenerator<Answer> => request =>
  awaitCompactionTurn(scope.next({ ...baseFacts, payload: request }), scope);

const finishCompaction = <Answer extends CompactHistoryAnswer>(
  resolved: {
    readonly turn: OpenAIResponsesCompactionTurn<Answer, OpenAIResponsesResultEx>;
    readonly usage?: Deferred<UsageObservation> | undefined;
  },
  scope: Pick<StageScope<GatewayServices>, 'createStream'>,
) => {
  const { turn, usage } = resolved;
  if (turn.outcome.kind === 'error') {
    return {
      ...turn.answer,
      http: turn.http,
      outcome: turn.outcome,
      ...(usage !== undefined ? { usage } : {}),
    };
  }

  return {
    ...turn.answer,
    http: turn.http,
    outcome: {
      kind: 'stream' as const,
      stream: streamFromCompactionResult(scope, turn.outcome.result),
    },
    ...(usage !== undefined ? { usage } : {}),
  };
};

const runSimulatedCompaction = async <Answer extends CompactHistoryAnswer>(
  payload: CanonicalOpenAIResponsesPayload,
  generate: CompactionGenerator<Answer>,
  scope: CompactionScope & Pick<StageScope<GatewayServices>, 'createStream' | 'log'>,
) => {
  const tracker = createCompactionTurnTracker(scope);
  const resolved = await simulateOpenAIResponsesCompaction(payload, generate, tracker, () => {
    scope.log.warn('Floway: OpenAI Responses compact shim returned no assistant text, retrying with the legacy summarizer');
  });
  return finishCompaction(resolved, scope);
};

const runDecryptedCompaction = async <Answer extends CompactHistoryAnswer>(
  initialTurn: Promise<OpenAIResponsesCompactionTurn<Answer, OpenAIResponsesResultEx>>,
  requestModel: string,
  generate: CompactionGenerator<Answer>,
  scope: CompactionScope & Pick<StageScope<GatewayServices>, 'createStream'>,
) => {
  const tracker = createCompactionTurnTracker(scope);
  const resolved = await decryptOpenAIResponsesCompaction(await initialTurn, requestModel, generate, tracker);
  return finishCompaction(resolved, scope);
};

export const compactOpenAIResponsesHistory = defineStage({
  name: 'openaiResponses.compact-history',
  through: {
    request: {
      needs: {
        payload: required<CanonicalOpenAIResponsesPayload>(),
        model: required<UpstreamModelSnapshot>(),
        target: required<ChatTargetApi>(),
      },
      provides: { payload: required<CanonicalOpenAIResponsesPayload>() },
      consumes: [],
    },
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiResponses'>>(),
        usage: optional<Deferred<UsageObservation>>(),
      },
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiResponses'>>(),
        usage: optional<Deferred<UsageObservation>>(),
      },
      consumes: [],
    },
  },
  execute(facts, scope) {
    const payload = expandShimCompactionItems(facts.payload);
    const { enabledFlags } = facts.model;
    const simulate = facts.target !== 'openaiResponses' || enabledFlags.includes('openai-responses-compact-shim');
    const decrypt = enabledFlags.includes('openai-responses-compact-decrypt');
    if (!containsCompactionTrigger(payload.input) || (!simulate && !decrypt)) {
      return scope.next(payload === facts.payload ? facts : { ...facts, payload });
    }

    const { payload: _rawPayload, ...baseFacts } = facts;
    const generate = createCompactionGenerator(baseFacts, scope);
    if (simulate) {
      return runSimulatedCompaction(payload, generate, scope);
    }

    const requestModel = payload.model;
    const initialTurn = generate(payload);
    return runDecryptedCompaction(initialTurn, requestModel, generate, scope);
  },
});
