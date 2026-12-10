import { describe, expect, test } from 'vitest';

import { copilotAnthropicMessagesRewriteContextErrorStage } from '../../../../../src/pipelines/chat/anthropic-messages/stages/rewrite-context-error.ts';
import {
  compose,
  defineTerminal,
  err,
  getHeader,
  ok,
  required,
  type Result,
} from '@floway-dev/pipeline';
import { PROMPT_TOO_LONG_MESSAGE } from '@floway-dev/protocols/anthropic-messages';
import {
  runPipeline,
  stubUpstreamModel,
  stubUpstreamServices,
  stubUpstreamSnapshot,
} from '@floway-dev/test-utils';
import {
  protocolOpSpaces,
  UPSTREAM_ANTHROPIC_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  upstreamBaseSpace,
  type HttpResponseHead,
  type HttpTransportFailure,
  type UpstreamOperationError,
  type UpstreamProtocolResponse,
} from '@floway-dev/upstream';

describe('copilotAnthropicMessagesRewriteContextErrorStage', () => {
  test('rewrites Copilot context-window errors to 400 prompt-too-long protocol error while preserving headers', async () => {
    expect(copilotAnthropicMessagesRewriteContextErrorStage.name).toBe('copilot:anthropic-messages:rewrite-context-error');

    const pipeline = compose({
      name: 'test:copilot-rewrite-context-error',
      spaces: [upstreamBaseSpace, protocolOpSpaces.anthropicMessages],
      request: UPSTREAM_ANTHROPIC_REQUEST,
      response: UPSTREAM_PIPELINE_RESPONSE,
      stages: [
        copilotAnthropicMessagesRewriteContextErrorStage,
        defineTerminal({
          name: 'test:emit-413',
          response: {
            'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
            response: required<Result<UpstreamProtocolResponse<'anthropicMessages'>, UpstreamOperationError<'anthropicMessages'>>>(),
          },
          execute: async () => ({
            'outbound.http.head': ok({ status: 413, headers: [['x-request-id', 'req_413'] as const] }),
            response: err({
              kind: 'raw' as const,
              body: { kind: 'text' as const, text: 'Request body is too large for model context window' },
            }),
          }),
        }),
      ],
    });

    const rewritten = await runPipeline(
      pipeline,
      {
        upstream: stubUpstreamSnapshot({ kind: 'copilot' }),
        model: stubUpstreamModel(),
        payload: { max_tokens: 16, messages: [] },
        anthropicBeta: [],
      },
      stubUpstreamServices(),
    );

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
