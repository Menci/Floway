import {
  emitUsageEntries,
  requestOnlyUsageEntry,
  telemetryIdentity,
  type GatewayServices,
} from '../../../../common/index.ts';
import {
  createStream,
  defineStep,
  ok,
  required,
  service,
  type Result,
} from '@floway-dev/pipeline';
import type { TextValue } from '@floway-dev/protocols/common';
import {
  openaiResponsesResultToEvents,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesResultEx,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import {
  operationOk,
  type OperationStreamError,
  type ProtocolOperationResult,
  type UpstreamModel,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

// Codex opens every WebSocket session with a `generate: false` prewarm. Answer
// locally on the WebSocket pipeline only so HTTP `generate: false` is never
// intercepted, while committing the staged input snapshot and recording a
// zero-token request row without dialing an upstream.
// https://github.com/openai/codex/blob/6989c6548b3737f108e2bb5ae1171b1d2032e30c/codex-rs/core/src/client.rs#L2181-L2184
export const answerOpenAIResponsesWebSocketWarmupStage = defineStep({
  name: 'gateway:openai-responses-websocket:answer-websocket-warmup',
  services: service<GatewayServices>(),
  request: {
    needs: {
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModel>(),
      payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
    },
  },
  shortCircuit: {
    response: required<ProtocolOperationResult<'openaiResponses'>>(),
  },
  execute: async (req, scope) => {
    if (req.payload.generate !== false) return await scope.next(req);

    const identity = telemetryIdentity(req.upstream, req.model);
    emitUsageEntries(scope, [requestOnlyUsageEntry(identity)]);

    const result: OpenAIResponsesResultEx = {
      id: '',
      object: 'response',
      model: req.model.id,
      status: 'completed',
      output: [],
      error: null,
      incomplete_details: null,
      usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
    };

    const stream = createStream(scope, producer =>
      (async function* (): AsyncGenerator<Result<OpenAIResponsesStreamEventEx, OperationStreamError>> {
        for (const frame of openaiResponsesResultToEvents(result, { genericOutputItems: true })) {
          if (producer.signal.aborted) return;
          yield ok(frame.event);
        }
      })());

    return {
      response: operationOk({ status: 200, headers: [] }, stream),
    };
  },
});
