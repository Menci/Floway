import { test } from 'vitest';

import { CLAUDE_AGENT_USER_AGENT } from '../../../../../src/auth.ts';
import { setClaudeAgentHeaders } from '../../../../../src/pipelines/chat/anthropic-messages/stages/set-claude-agent-headers.ts';
import { setCompactHeaders } from '../../../../../src/pipelines/chat/anthropic-messages/stages/set-compact-headers.ts';
import { setInteractionIdHeader } from '../../../../../src/pipelines/chat/anthropic-messages/stages/set-interaction-id-header.ts';
import { createAnthropicSetInitiatorHeader } from '../../../../../src/pipelines/chat/common/stages/anthropic-set-initiator-header.ts';
import { setIdentityHeaders } from '../../../../../src/pipelines/common/stages/set-identity-headers.ts';
import { inspectPipeline, type StageFixture } from '../../../inspect.ts';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import { assertEquals, stubUpstreamModel } from '@floway-dev/test-utils';

const setInitiatorHeader = createAnthropicSetInitiatorHeader<'anthropicMessages'>('copilot.anthropicMessages.setInitiatorHeader');

const invocation = (payload: AnthropicMessagesPayload): StageFixture<'anthropicMessages'> => ({
  payload,
  headers: new Headers(),
  anthropicBeta: [],
  model: stubUpstreamModel({ endpoints: { anthropicMessages: {} } }),
});

const COMPACT_LAST_MESSAGE_TEXT =
  'Your task is to create a detailed summary of the conversation so far.\n\n' +
  'CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.\n\n' +
  'Pending Tasks:\n- finish refactor\n\nCurrent Work:\n- reviewing diff';

test('Claude Code SDK compact request: Claude-agent overrides compact intent, both halves of metadata threaded through', async () => {
  const fixture = invocation({
    model: 'claude-test',
    max_tokens: 10,
    metadata: { user_id: JSON.stringify({ device_id: 'dev-1', session_id: 'sess-1' }) },
    messages: [{ role: 'user', content: COMPACT_LAST_MESSAGE_TEXT }],
  });

  const ctx = await inspectPipeline(
    'anthropicMessages',
    h => h.space.compose('test.headerOrder', {
      entry: h.entry,
      exit: h.exit,
      stages: [
        h.verifyCanary,
        setIdentityHeaders,
        setCompactHeaders,
        setClaudeAgentHeaders,
        setInteractionIdHeader,
        setInitiatorHeader,
        h.injectCanary,
      ],
      ending: h.ending,
    }),
    fixture,
  );

  assertEquals(ctx.headers.get('x-initiator'), 'user');
  assertEquals(ctx.headers.get('x-interaction-type'), 'messages-proxy');
  assertEquals(ctx.headers.get('openai-intent'), 'messages-proxy');
  assertEquals(ctx.headers.get('user-agent'), CLAUDE_AGENT_USER_AGENT);
  assertEquals(ctx.headers.get('copilot-integration-id'), null);
  assertEquals(ctx.headers.get('x-interaction-id'), 'abe633f3-a47a-4758-974e-abe9160daf36');
});
