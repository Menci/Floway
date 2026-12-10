import {
  requestOnlyUsageEntry,
  telemetryIdentity,
  type GatewayServices,
} from '../../../../common/index.ts';
import { emitUsageEntries } from '../../../../common/lib/metering.ts';
import {
  carryResources,
  createStream,
  defineStep,
  ok,
  required,
  service,
  type Result,
} from '@floway-dev/pipeline';
import {
  openaiResponsesResultToEvents,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesResultEx,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import type {
  HttpResponseHead,
  HttpTransportFailure,
  UpstreamModel,
  UpstreamOperationError,
  UpstreamProtocolResponse,
  UpstreamSnapshot,
  UpstreamStreamError,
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
      payload: required<CanonicalOpenAIResponsesPayload>(),
    },
  },
  shortCircuit: {
    'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
    response: required<Result<UpstreamProtocolResponse<'openaiResponses'>, UpstreamOperationError<'openaiResponses'>>>(),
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
      (async function* (): AsyncGenerator<Result<OpenAIResponsesStreamEventEx, UpstreamStreamError>> {
        for (const frame of openaiResponsesResultToEvents(result, { genericOutputItems: true })) {
          if (producer.signal.aborted) return;
          yield ok(frame.event);
        }
      })());

    return {
      'outbound.http.head': ok({ status: 200, headers: [] }),
      response: carryResources(ok(stream), stream),
    };
  },
});
