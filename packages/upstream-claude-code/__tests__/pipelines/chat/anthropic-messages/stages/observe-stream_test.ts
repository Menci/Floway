import { afterEach, expect, test, vi } from 'vitest';

import { claudeCodeMessagesFacts } from '../../../../../src/pipelines/chat/anthropic-messages/lib/facts.ts';
import { observeStream } from '../../../../../src/pipelines/chat/anthropic-messages/stages/observe-stream.ts';
import { HttpTransportError, type HttpResponseFact } from '@floway-dev/http';
import { asEntry, createHostScope, required, type Result } from '@floway-dev/pipeline';
import type { AnthropicMessagesStreamEventEx } from '@floway-dev/protocols/anthropic-messages';
import { createResponseCanary, createTestUpstreamServices, stubUpstreamModel, stubUpstreamSnapshot } from '@floway-dev/test-utils';
import {
  toUpstreamModelSnapshot,
  type ProtocolStreamError,
  type UpstreamModelSnapshot,
  type UpstreamOutcome,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const upstream = stubUpstreamSnapshot({ id: 'up_cc_stream', kind: 'claude-code' });
const model = toUpstreamModelSnapshot(stubUpstreamModel({
  id: 'claude-sonnet-4-5',
  upstreamModelId: 'claude-sonnet-4-5-20250929',
  endpoints: { anthropicMessages: {} },
}));

const runObserveStream = async (options: {
  controller?: AbortController;
  items: (signal: AbortSignal) => AsyncGenerator<Result<AnthropicMessagesStreamEventEx, ProtocolStreamError>, void, unknown>;
}) => {
  const canary = createResponseCanary(claudeCodeMessagesFacts);
  const ending = canary.space.defineStage({
    name: 'test.stream',
    request: {
      needs: {
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
      },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
      },
    },
    async execute(_facts, scope) {
      const stream = scope.createStream(producer => options.items(producer.signal));
      return {
        http: { status: 200, statusText: 'OK', headers: [['request-id', 'req_123']], body: null },
        outcome: { kind: 'stream', stream },
      };
    },
  });

  const pipeline = canary.space.compose('test.observe-stream', {
    entry: {
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModelSnapshot>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
    },
    stages: [canary.assert, observeStream, canary.inject],
    ending,
  });

  const controller = options.controller ?? new AbortController();
  const host = createHostScope({ signal: controller.signal, waitUntil: () => {} });
  const call = host.run(asEntry(pipeline), { upstream, model }, { services: createTestUpstreamServices() });
  const answer = await call;
  const received: Result<AnthropicMessagesStreamEventEx, ProtocolStreamError>[] = [];
  if (answer.outcome.kind === 'stream') {
    for await (const item of host.read(answer.outcome.stream)) received.push(item);
  }
  host.discard(call);
  host.close();
  return received;
};

afterEach(() => vi.restoreAllMocks());

test('observe-stream stays silent on complete streams and aborted streams, and warns on non-aborted incomplete streams', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

  const complete = await runObserveStream({
    async *items() {
      yield { ok: true, value: { type: 'ping' } };
      yield { ok: true, value: { type: 'message_stop' } };
    },
  });
  expect(complete).toHaveLength(2);
  expect(warn).not.toHaveBeenCalled();

  const abortController = new AbortController();
  const aborted = await runObserveStream({
    controller: abortController,
    async *items(signal) {
      yield { ok: true, value: { type: 'ping' } };
      abortController.abort(new Error('client gone'));
      yield { ok: false, error: { kind: 'abort', cause: signal.reason } };
    },
  });
  expect(aborted).toHaveLength(2);
  expect(warn).not.toHaveBeenCalled();

  const transportErr = new HttpTransportError(new Error('upstream EOF'));
  const incomplete = await runObserveStream({
    async *items() {
      yield { ok: true, value: { type: 'ping' } };
      yield { ok: false, error: { kind: 'transport', cause: transportErr } };
    },
  });
  expect(incomplete).toHaveLength(2);
  expect(warn).toHaveBeenCalledTimes(1);
  const logged = warn.mock.calls.flat().map(part => String(part)).join(' ');
  expect(logged).toContain('claude-code.anthropicMessages.observe-stream');
  expect(logged).toContain('claude_code_messages_stream_incomplete');
  expect(logged).toContain('req_123');
});
