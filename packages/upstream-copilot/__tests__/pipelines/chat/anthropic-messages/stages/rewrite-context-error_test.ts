import { describe, expect, test } from 'vitest';

import { copilotAnthropicMessagesRewriteContextErrorStage } from '../../../../../src/pipelines/chat/anthropic-messages/stages/rewrite-context-error.ts';
import { err, getHeader, ok } from '@floway-dev/pipeline';
import { PROMPT_TOO_LONG_MESSAGE } from '@floway-dev/protocols/anthropic-messages';
import {
  runStepStageContract,
  stubUpstreamModel,
  stubUpstreamServices,
  stubUpstreamSnapshot,
} from '@floway-dev/test-utils';
import {
  UPSTREAM_ANTHROPIC_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  upstreamOpSpaces,
} from '@floway-dev/upstream';

describe('copilotAnthropicMessagesRewriteContextErrorStage', () => {
  test('rewrites Copilot context-window errors to 400 prompt-too-long protocol error while preserving headers', async () => {
    expect(copilotAnthropicMessagesRewriteContextErrorStage.name).toBe('copilot:anthropic-messages:rewrite-context-error');

    const rewritten = await runStepStageContract({
      space: upstreamOpSpaces.anthropicMessages,
      stage: copilotAnthropicMessagesRewriteContextErrorStage,
      requestSpec: UPSTREAM_ANTHROPIC_REQUEST,
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec: UPSTREAM_ANTHROPIC_REQUEST,
      childResponseSpec: UPSTREAM_PIPELINE_RESPONSE,
      request: {
        upstream: stubUpstreamSnapshot({ kind: 'copilot' }),
        model: stubUpstreamModel(),
        payload: { max_tokens: 16, messages: [] },
        anthropicBeta: [],
      },
      services: stubUpstreamServices(),
      next: async () => ({
        'outbound.http.head': ok({ status: 413, headers: [['x-request-id', 'req_413'] as const] }),
        response: err({
          kind: 'raw' as const,
          body: { kind: 'text' as const, text: 'Request body is too large for model context window' },
        }),
      }),
    });

    expect(rewritten.response['outbound.http.head'].ok).toBe(true);
    if (rewritten.response['outbound.http.head'].ok) {
      expect(rewritten.response['outbound.http.head'].value.status).toBe(400);
      expect(getHeader(rewritten.response['outbound.http.head'].value.headers, 'x-request-id')).toBe('req_413');
    }
    expect(rewritten.response.response).toEqual({
      ok: false,
      error: {
        kind: 'protocol',
        error: {
          type: 'error',
          error: { type: 'invalid_request_error', message: PROMPT_TOO_LONG_MESSAGE },
        },
      },
    });
  });
});
