import { localHttpHead } from '../../../common/lib/errors.ts';
import type { ChatDelivery } from '../../common/facts.ts';
import { completeOpenAIResponsesCompaction } from '../../openai-responses/lib/compaction-resource.ts';
import { hydrateOpenAIResponsesInput } from '../../openai-responses/lib/items/hydrate.ts';
import { persistOpenAIResponsesCompactionResult } from '../../openai-responses/lib/items/output.ts';
import { createOpenAIResponsesResponseId } from '../../openai-responses/lib/response-id.ts';
import { openaiResponsesCompactSpace } from '../lib/facts.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesCompactPayload } from '@floway-dev/protocols/openai-responses';
import type { UpstreamOutcome } from '@floway-dev/upstream';

const { defineStage } = openaiResponsesCompactSpace;

export const openAIResponsesCompactClientOutput = defineStage({
  name: 'openaiResponsesCompact.client-output',
  through: {
    request: {
      needs: {
        payload: required<CanonicalOpenAIResponsesCompactPayload>(),
        delivery: required<ChatDelivery>(),
      },
      provides: {
        payload: required<CanonicalOpenAIResponsesCompactPayload>(),
      },
      consumes: [],
    },
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiResponsesCompact'>>(),
      },
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiResponsesCompact'>>(),
      },
      consumes: [],
    },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiResponsesCompact'>>(),
    },
  },
  async execute(facts, scope) {
    const { createdAt } = facts.delivery;
    if (createdAt === undefined) throw new TypeError('OpenAI Responses delivery requires createdAt');
    const store = scope.services.responsesStore(createdAt * 1000, facts.payload.store ?? undefined);
    const hydrated = await hydrateOpenAIResponsesInput(facts.payload, store);
    if (!hydrated.ok) return hydrated.failure;

    const answer = await scope.next({ ...facts, payload: hydrated.payload });
    const { http, outcome } = answer;
    if (outcome.kind !== 'result') return answer;
    if (outcome.result.usage == null) {
      return {
        ...answer,
        http: { ...localHttpHead(502), headers: http?.headers ?? [] },
        outcome: {
          kind: 'error',
          source: 'upstream',
          error: {
            error: {
              type: 'internal_error',
              message: 'OpenAI Responses compaction upstream reported no token usage; the compaction resource requires it',
            },
          },
        },
      };
    }

    const persisted = await persistOpenAIResponsesCompactionResult(outcome.result, {
      store,
      responseId: createOpenAIResponsesResponseId(),
    });
    return {
      ...answer,
      outcome: {
        kind: 'result',
        result: completeOpenAIResponsesCompaction(persisted, createdAt),
      },
    };
  },
});
