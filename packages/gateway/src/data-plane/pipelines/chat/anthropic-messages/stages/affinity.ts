import type { ModelCandidate } from '../../../../models/resolution.ts';
import type { SelectedCandidate } from '../../../common/facts.ts';
import { chatOperationFacts } from '../../common/facts.ts';
import {
  affinityIdentityForCandidate,
  selectAffinityCandidates,
} from '../../common/lib/affinity.ts';
import {
  anthropicServeFailureError,
  noViableCandidateFailure,
} from '../../common/lib/protocol-errors.ts';
import {
  analyzeAnthropicMessagesAffinity,
  wrapAnthropicMessagesAffinityEgress,
} from '../lib/affinity.ts';
import { anthropicMessagesGenerateTarget } from '../lib/request-shaping.ts';
import {
  serializeAnthropicMessagesEventStream,
  shouldSerializeAnthropicStreamItems,
} from '../lib/serialize-stream.ts';
import { getHeader, type HttpHeaders, type HttpResponseFact } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import type {
  AnthropicMessagesRequestPayload,
  UpstreamOutcome,
} from '@floway-dev/upstream';

export const anthropicMessagesAffinityStage = chatOperationFacts<'anthropicMessages'>().defineStage({
  name: 'anthropic-messages:affinity',
  through: {
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        requestedModel: required<string>(),
        payload: required<AnthropicMessagesRequestPayload>(),
        candidates: required<readonly ModelCandidate[]>(),
        sawModel: required<boolean>(),
      },
      provides: {
        candidates: required<readonly ModelCandidate[]>(),
      },
    },
    response: {
      needs: {
        outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
        selectedCandidate: optional<SelectedCandidate>(),
      },
      provides: {
        outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
      },
    },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
    },
  },
  execute: async (facts, scope) => {
    const viable = facts.candidates.filter(candidate => anthropicMessagesGenerateTarget.canServe(candidate.model.endpoints));
    if (viable.length === 0) {
      return {
        http: null,
        outcome: {
          kind: 'error',
          error: anthropicServeFailureError(
            noViableCandidateFailure(facts.sawModel, facts.requestedModel),
            'generate',
          ),
        },
      };
    }

    const affinity = await analyzeAnthropicMessagesAffinity(facts.payload.body, scope.services.affinityCodec);
    const ordered = selectAffinityCandidates(viable, affinity);
    if ('kind' in ordered) {
      return {
        http: null,
        outcome: {
          kind: 'error',
          error: anthropicServeFailureError(ordered, 'generate'),
        },
      };
    }

    const back = await scope.next({
      ...facts,
      candidates: ordered.candidates,
    });
    if (back.outcome.kind !== 'stream') return back;

    const selected = back.selectedCandidate;
    const enabledFlags = selected?.model.enabledFlags ?? [];
    const userAgent = getHeader(facts['http.headers'], 'user-agent');
    const serializeEnabled = shouldSerializeAnthropicStreamItems(enabledFlags, userAgent);

    const stream = scope.wrapStream(back.outcome.stream, async function* (inner, producer) {
      const cursor = producer.read(inner);
      try {
        const serialized = serializeAnthropicMessagesEventStream(cursor, serializeEnabled);
        if (selected !== undefined) {
          yield* wrapAnthropicMessagesAffinityEgress(serialized, {
            codec: producer.services.affinityCodec,
            affinity: affinityIdentityForCandidate(selected),
          });
        } else {
          yield* serialized;
        }
      } finally {
        cursor.discard();
      }
    });

    return {
      ...back,
      outcome: { kind: 'stream', stream },
    };
  },
});
