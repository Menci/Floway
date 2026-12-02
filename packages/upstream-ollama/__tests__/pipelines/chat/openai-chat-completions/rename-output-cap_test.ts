import { test } from 'vitest';

import { renameOutputCapStage } from '../../../../src/pipelines/chat/openai-chat-completions/stages/rename-output-cap.ts';
import type { HttpTransportResult } from '@floway-dev/http';
import { asEntry, required } from '@floway-dev/pipeline';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import {
  assertEquals,
  createTestHostScope,
  PIPELINE_CANARY_KEY,
  stubUpstreamServices,
  withCanaryExit,
  withCanaryResponse,
  withCanarySpace,
} from '@floway-dev/test-utils';
import { upstreamOperationFacts } from '@floway-dev/upstream';

// Ollama's shim has no `max_completion_tokens` field, so a cap expressed that
// way never reaches `num_predict`. The rename keeps the caller's number while
// leaving a payload that already speaks the legacy field alone.
test.each([
  { limits: { max_completion_tokens: 0 }, expected: { max_tokens: 0 } },
  { limits: { max_tokens: null, max_completion_tokens: 128000 }, expected: { max_tokens: null, max_completion_tokens: 128000 } },
])('Ollama maps the modern output cap onto its legacy field and preserves canary keys for $limits', async ({ limits, expected }) => {
  const canarySpace = withCanarySpace(upstreamOperationFacts<'openaiChatCompletions'>());
  let seenPayload: OpenAIChatCompletionsPayloadEx | undefined;
  const canaryToken = 'ollama-cap-canary';

  const entry = asEntry(canarySpace.compose('test:ollama-rename-output-cap', {
    entry: { payload: required<OpenAIChatCompletionsPayloadEx>() },
    exit: withCanaryExit({ 'http.result': required<HttpTransportResult>() }),
    stages: [renameOutputCapStage],
    ending: canarySpace.defineStage({
      name: 'inspect',
      request: { needs: { payload: required<OpenAIChatCompletionsPayloadEx>() } },
      return: { provides: withCanaryExit({ 'http.result': required<HttpTransportResult>() }) },
      execute: async facts => {
        seenPayload = facts.payload;
        const httpResult: HttpTransportResult = { ok: false, error: { kind: 'transport', cause: null, message: 'probe' } };
        return withCanaryResponse({ 'http.result': httpResult }, canaryToken);
      },
    }),
  }));

  const { host, errors, settle } = createTestHostScope();
  const call = host.run(
    entry,
    { payload: { model: 'gpt-oss:120b', messages: [{ role: 'user', content: 'hi' }], ...limits } },
    { services: stubUpstreamServices() },
  );
  const res = await call;
  assertEquals(res[PIPELINE_CANARY_KEY], canaryToken);
  assertEquals(seenPayload, { model: 'gpt-oss:120b', messages: [{ role: 'user', content: 'hi' }], ...expected });
  host.discard(call);
  host.close();
  await settle();
  assertEquals(errors, []);
});
