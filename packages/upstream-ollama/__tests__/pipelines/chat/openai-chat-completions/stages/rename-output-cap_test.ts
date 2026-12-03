import { test } from 'vitest';

import { renameOutputCapStage } from '../../../../../src/pipelines/chat/openai-chat-completions/stages/rename-output-cap.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { asEntry, optional, required } from '@floway-dev/pipeline';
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
])('Ollama maps the modern output cap onto its legacy field for $limits and preserves canary', async ({ limits, expected }) => {
  const space = withCanarySpace(upstreamOperationFacts<'openaiChatCompletions'>());
  let forwarded: OpenAIChatCompletionsPayloadEx | undefined;
  const terminal = space.defineStage({
    name: 'capture',
    request: { needs: { payload: required<OpenAIChatCompletionsPayloadEx>() } },
    return: { provides: { http: required<HttpResponseFact | null>(), [PIPELINE_CANARY_KEY]: optional<unknown>() } },
    execute: async facts => {
      forwarded = facts.payload;
      return withCanaryResponse({ http: null }, 'ollama-cap-canary');
    },
  });
  const entry = asEntry(space.compose('test:ollama-rename-output-cap', {
    entry: { payload: required<OpenAIChatCompletionsPayloadEx>() },
    exit: withCanaryExit({ http: required<HttpResponseFact | null>() }),
    stages: [renameOutputCapStage],
    ending: terminal,
  }));

  const { host, settle } = createTestHostScope();
  const call = host.run(entry, {
    payload: { model: 'gpt-oss:120b', messages: [{ role: 'user', content: 'hi' }], ...limits },
  }, { services: stubUpstreamServices() });
  const result = await call;
  host.abort(call).discard();
  host.close();
  await settle();

  assertEquals(forwarded, { model: 'gpt-oss:120b', messages: [{ role: 'user', content: 'hi' }], ...expected });
  assertEquals(result[PIPELINE_CANARY_KEY], 'ollama-cap-canary');
});
