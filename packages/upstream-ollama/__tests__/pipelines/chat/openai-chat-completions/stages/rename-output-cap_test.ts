import { describe, expect, test } from 'vitest';

import { renameOutputCapStage } from '../../../../../src/pipelines/chat/openai-chat-completions/stages/rename-output-cap.ts';
import { err, required } from '@floway-dev/pipeline';
import { runStepStageContract } from '@floway-dev/pipeline/testing';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import { upstreamOpSpaces } from '@floway-dev/upstream';
import { stubUpstreamServices } from '@floway-dev/upstream/testing';

describe('Ollama rename-output-cap stage', () => {
  // Ollama's shim has no `max_completion_tokens` field, so a cap expressed that
  // way never reaches `num_predict`. The rename keeps the caller's number while
  // leaving a payload that already speaks the legacy field alone.
  test.each([
    { limits: { max_completion_tokens: 0 }, expected: { max_tokens: 0 } },
    { limits: { max_tokens: null, max_completion_tokens: 128000 }, expected: { max_tokens: null, max_completion_tokens: 128000 } },
  ])('maps the modern output cap onto its legacy field for $limits', async ({ limits, expected }) => {
    expect(renameOutputCapStage.name).toBe('ollama:openai-chat-completions:rename-output-cap');
    let forwarded: OpenAIChatCompletionsPayloadEx | undefined;

    await runStepStageContract({
      space: upstreamOpSpaces.openaiChatCompletions,
      stage: renameOutputCapStage,
      requestSpec: { payload: required },
      responseSpec: { 'http.head': required, response: required },
      childRequestSpec: { payload: required },
      childResponseSpec: { 'http.head': required, response: required },
      request: {
        payload: {
          model: 'gpt-oss:120b',
          messages: [{ role: 'user', content: 'hi' }],
          ...limits,
        },
      },
      services: stubUpstreamServices(),
      next: async req => {
        forwarded = req.payload;
        return {
          'http.head': null,
          response: err({ source: 'local' as const, status: 400, body: { kind: 'none' as const } }),
        };
      },
    });

    expect(forwarded).toEqual({
      model: 'gpt-oss:120b',
      messages: [{ role: 'user', content: 'hi' }],
      ...expected,
    });
  });
});
