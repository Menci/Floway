import { localHttpHead } from '../../../common/lib/errors.ts';
import { openaiResponsesFacts } from '../lib/facts.ts';
import { syntheticEventsFromResult } from '../lib/items/output.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required, type Result } from '@floway-dev/pipeline';
import type {
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import type {
  ProtocolStreamError,
  UpstreamModelSnapshot,
  UpstreamOutcome,
} from '@floway-dev/upstream';

const { defineStage } = openaiResponsesFacts;

// The WebSocket client continues from the empty response's ID after prewarm.
// https://github.com/openai/codex/blob/6989c6548b3737f108e2bb5ae1171b1d2032e30c/codex-rs/core/src/client.rs#L2181-L2184
export const answerOpenAIResponsesWebSocketWarmup = defineStage({
  name: 'openaiResponses.answer-websocket-warmup',
  through: {
    request: {
      needs: {
        payload: required<CanonicalOpenAIResponsesPayload>(),
        model: required<UpstreamModelSnapshot>(),
        'ws.responseId': required<string>(),
      },
      provides: {},
      consumes: ['ws.responseId'],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiResponses'>>(),
    },
  },
  execute(facts, scope) {
    const {
      'ws.responseId': wsResponseId,
      ...rest
    } = facts;

    if (rest.payload.generate !== false) {
      return scope.next(rest);
    }

    const modelId = rest.model.id;
    const stream = scope.createStream(
      async function* (): AsyncGenerator<Result<OpenAIResponsesStreamEventEx, ProtocolStreamError>> {
        for await (const frame of syntheticEventsFromResult({
          id: wsResponseId,
          object: 'response',
          model: modelId,
          status: 'completed',
          output: [],
          error: null,
          incomplete_details: null,
          usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
        })) {
          if (frame.type === 'event') yield { ok: true, value: frame.event };
        }
      },
    );

    return Promise.resolve({
      http: localHttpHead(200),
      outcome: { kind: 'stream', stream },
    });
  },
});
