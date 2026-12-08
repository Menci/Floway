import { recordUsage } from '../../../../shared/telemetry/usage.ts';
import { telemetryIdentityForCandidate } from '../../../common/metering.ts';
import { gatewayCoreSpaces } from '../../../common/space.ts';
import { createStream, ok, required, type Result } from '@floway-dev/pipeline';
import {
  openaiResponsesResultToEvents,
  type OpenAIResponsesResultEx,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import type { UpstreamStreamError } from '@floway-dev/upstream';

// Codex opens every WebSocket session with a `generate: false` prewarm. Answer
// locally on the WebSocket pipeline only so HTTP `generate: false` is never
// intercepted, while committing the staged input snapshot and recording a
// zero-token request row without dialing an upstream.
// https://github.com/openai/codex/blob/6989c6548b3737f108e2bb5ae1171b1d2032e30c/codex-rs/core/src/client.rs#L2181-L2184
export const answerWebSocketWarmupStage = gatewayCoreSpaces.openaiResponses.stage.step({
  name: 'gateway:openai-responses:answer-websocket-warmup',
  request: {
    needs: {
      candidate: required,
      payload: required,
    },
  },
  shortCircuit: {
    'http.head': required,
    response: required,
  },
  execute: async (req, scope) => {
    if (req.payload.generate !== false) return await scope.next(req);

    const identity = telemetryIdentityForCandidate(req.candidate, req.candidate.model.id);
    const keyId = scope.services.auth.apiKey.id;
    scope.services.dump?.success(identity, null);
    scope.detach(async services => {
      await recordUsage(keyId, identity, {}, {}, services.gatewayRepo);
    });

    const result: OpenAIResponsesResultEx = {
      id: '',
      object: 'response',
      model: req.candidate.model.id,
      status: 'completed',
      output: [],
      error: null,
      incomplete_details: null,
      usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
    };

    const stream = createStream(scope, () =>
      (async function* (): AsyncGenerator<Result<OpenAIResponsesStreamEventEx, UpstreamStreamError>> {
        for (const frame of openaiResponsesResultToEvents(result, { genericOutputItems: true })) {
          yield ok(frame.event);
        }
      })());

    return {
      'http.head': null,
      response: ok(stream),
    };
  },
});
