import { describe, expect, test } from 'vitest';

import { buildCopilotHeaders, CLAUDE_AGENT_USER_AGENT } from '../../../../../src/auth.ts';
import { copilotAnthropicMessagesApplyIdentityStage } from '../../../../../src/pipelines/chat/anthropic-messages/stages/apply-identity.ts';
import { err, getHeader, hasHeader, ok, required, type HttpHeaders } from '@floway-dev/pipeline';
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

describe('copilotAnthropicMessagesApplyIdentityStage', () => {
  test('switches eligible models to Claude Code proxy identity and threads deterministic x-interaction-id', async () => {
    expect(copilotAnthropicMessagesApplyIdentityStage.name).toBe('copilot:anthropic-messages:apply-identity');

    let observedHeaders: HttpHeaders = [];
    await runStepStageContract({
      space: upstreamOpSpaces.anthropicMessages,
      stage: copilotAnthropicMessagesApplyIdentityStage,
      requestSpec: {
        ...UPSTREAM_ANTHROPIC_REQUEST,
        'outbound.http.headers': required,
      },
      responseSpec: UPSTREAM_PIPELINE_RESPONSE,
      childRequestSpec: {
        ...UPSTREAM_ANTHROPIC_REQUEST,
        'outbound.http.headers': required,
      },
      childResponseSpec: UPSTREAM_PIPELINE_RESPONSE,
      request: {
        upstream: stubUpstreamSnapshot({ kind: 'copilot' }),
        model: stubUpstreamModel({ upstreamModelId: 'claude-sonnet-4.6' }),
        payload: {
          max_tokens: 16,
          messages: [],
          metadata: { user_id: JSON.stringify({ device_id: 'dev-1', session_id: 'sess-1' }) },
        },
        anthropicBeta: [],
        'outbound.http.headers': buildCopilotHeaders('tok-test'),
      },
      services: stubUpstreamServices(),
      next: async req => {
        observedHeaders = req['outbound.http.headers'];
        return {
          'outbound.http.head': ok({ status: 400, headers: [] }),
          response: err({ kind: 'raw' as const, body: { kind: 'none' as const } }),
        };
      },
    });

    expect(hasHeader(observedHeaders, 'copilot-integration-id')).toBe(false);
    expect(getHeader(observedHeaders, 'user-agent')).toBe(CLAUDE_AGENT_USER_AGENT);
    expect(getHeader(observedHeaders, 'openai-intent')).toBe('messages-proxy');
    expect(getHeader(observedHeaders, 'x-interaction-type')).toBe('messages-proxy');
    expect(getHeader(observedHeaders, 'x-interaction-id')).toBe('abe633f3-a47a-4758-974e-abe9160daf36');
  });
});
