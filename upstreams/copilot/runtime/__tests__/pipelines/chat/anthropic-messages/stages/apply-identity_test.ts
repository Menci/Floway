import { describe, expect, test } from 'vitest';

import { buildCopilotHeaders, CLAUDE_AGENT_USER_AGENT } from '../../../../../src/auth.ts';
import { copilotAnthropicMessagesApplyIdentityStage } from '../../../../../src/pipelines/chat/anthropic-messages/stages/apply-identity.ts';
import { stubCopilotServices } from '../../../../helpers.ts';
import {
  compose,
  defineTerminal,
  getHeader,
  hasHeader,
  required,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import { runPipeline } from '@floway-dev/test-utils';
import {
  protocolOpSpaces,
  UPSTREAM_ANTHROPIC_REQUEST,
  upstreamSpace,
} from '@floway-dev/upstream';
import { stubUpstreamModel, stubUpstreamSnapshot } from '@floway-dev/upstream/testing';

describe('copilotAnthropicMessagesApplyIdentityStage', () => {
  test('switches eligible models to Claude Code proxy identity and threads deterministic x-interaction-id', async () => {
    expect(copilotAnthropicMessagesApplyIdentityStage.name).toBe('copilot:anthropic-messages:apply-identity');

    let observedHeaders: HttpHeaders = [];
    const pipeline = compose({
      name: 'test:copilot-anthropic-apply-identity',
      spaces: [upstreamSpace, protocolOpSpaces.anthropicMessages],
      request: {
        ...UPSTREAM_ANTHROPIC_REQUEST,
        'outbound.http.headers': required,
      },
      response: {},
      stages: [
        copilotAnthropicMessagesApplyIdentityStage,
        defineTerminal({
          name: 'test:capture',
          request: { 'outbound.http.headers': required<HttpHeaders>() },
          response: {},
          execute: async req => {
            observedHeaders = req['outbound.http.headers'];
            return {};
          },
        }),
      ],
    });

    await runPipeline(
      pipeline,
      {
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
      stubCopilotServices(),
    );

    expect(hasHeader(observedHeaders, 'copilot-integration-id')).toBe(false);
    expect(getHeader(observedHeaders, 'user-agent')).toBe(CLAUDE_AGENT_USER_AGENT);
    expect(getHeader(observedHeaders, 'openai-intent')).toBe('messages-proxy');
    expect(getHeader(observedHeaders, 'x-interaction-type')).toBe('messages-proxy');
    expect(getHeader(observedHeaders, 'x-interaction-id')).toBe('abe633f3-a47a-4758-974e-abe9160daf36');
  });
});
