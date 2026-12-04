import { test } from 'vitest';

import { setCompactHeadersStage } from '../../../../src/pipelines/chat/anthropic-messages/stages/set-compact-headers.ts';
import { runCopilotStage } from '../../stage-harness.ts';
import { getHeader, hasHeader } from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import { assertEquals } from '@floway-dev/test-utils';

const COMPACT_LAST_MESSAGE_TEXT =
  'Your task is to create a detailed summary of the conversation so far.\n\n' +
  'CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.\n\n' +
  'Pending Tasks:\n- finish refactor\n\nCurrent Work:\n- reviewing diff';

const run = (body: AnthropicMessagesPayload) =>
  runCopilotStage({
    op: 'anthropicMessages',
    stage: setCompactHeadersStage,
    payload: { body, anthropicBeta: [] },
  });

test('Compact headers set when the last user message carries all three markers', async () => {
  const { forwardedHeaders } = await run({
    model: 'claude-test',
    max_tokens: 10,
    messages: [{ role: 'user', content: COMPACT_LAST_MESSAGE_TEXT }],
  });

  assertEquals(getHeader(forwardedHeaders, 'x-initiator'), 'agent');
  assertEquals(getHeader(forwardedHeaders, 'x-interaction-type'), 'conversation-compaction');
});

test('Compact headers set when the system prompt starts with a compact summarization prefix', async () => {
  const { forwardedHeaders } = await run({
    model: 'claude-test',
    max_tokens: 10,
    system: 'You are a helpful AI assistant tasked with summarizing conversations and other things.',
    messages: [{ role: 'user', content: 'go ahead' }],
  });

  assertEquals(getHeader(forwardedHeaders, 'x-initiator'), 'agent');
  assertEquals(getHeader(forwardedHeaders, 'x-interaction-type'), 'conversation-compaction');
});

test('Compact headers absent when the last message is assistant-role with compact-summary text', async () => {
  const { forwardedHeaders } = await run({
    model: 'claude-test',
    max_tokens: 10,
    messages: [
      { role: 'user', content: 'kick off' },
      { role: 'assistant', content: COMPACT_LAST_MESSAGE_TEXT },
    ],
  });

  assertEquals(hasHeader(forwardedHeaders, 'x-initiator'), false);
  assertEquals(hasHeader(forwardedHeaders, 'x-interaction-type'), false);
});

test('Auto-continue marks Claude Code resume prompts with x-initiator: agent only', async () => {
  const { forwardedHeaders } = await run({
    model: 'claude-test',
    max_tokens: 10,
    messages: [
      {
        role: 'user',
        content: 'This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\nMore detail follows.',
      },
    ],
  });

  assertEquals(getHeader(forwardedHeaders, 'x-initiator'), 'agent');
  assertEquals(hasHeader(forwardedHeaders, 'x-interaction-type'), false);
});
