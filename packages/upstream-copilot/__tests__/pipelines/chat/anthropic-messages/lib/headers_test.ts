import { test } from 'vitest';

import {
  anthropicMessagesHaveImage,
  classifyAnthropicCompact,
  deriveAnthropicInitiator,
  deriveAnthropicMessagesHeaders,
  normalizeCopilotAnthropicBeta,
} from '../../../../../src/pipelines/chat/anthropic-messages/lib/headers.ts';
import { getHeader, hasHeader } from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import { assertEquals } from '@floway-dev/test-utils';

const COMPACT_LAST_MESSAGE_TEXT =
  'Your task is to create a detailed summary of the conversation so far.\n\n' +
  'CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.\n\n' +
  'Pending Tasks:\n- finish refactor\n\nCurrent Work:\n- reviewing diff';

const basePayload = (overrides: Partial<AnthropicMessagesPayload> = {}): AnthropicMessagesPayload => ({
  max_tokens: 10,
  messages: [{ role: 'user', content: 'hi' }],
  ...overrides,
});

test('classifyAnthropicCompact detects last-message compact, auto-continue, and system-prompt compact while ignoring assistant replays', () => {
  assertEquals(
    classifyAnthropicCompact(basePayload({ messages: [{ role: 'user', content: COMPACT_LAST_MESSAGE_TEXT }] })),
    'compact-request',
  );
  assertEquals(
    classifyAnthropicCompact(basePayload({
      system: 'You are a helpful AI assistant tasked with summarizing conversations and other things.',
      messages: [{ role: 'user', content: 'go ahead' }],
    })),
    'compact-request',
  );
  assertEquals(
    classifyAnthropicCompact(basePayload({
      messages: [
        { role: 'user', content: 'kick off' },
        { role: 'assistant', content: COMPACT_LAST_MESSAGE_TEXT },
      ],
    })),
    null,
  );
  assertEquals(
    classifyAnthropicCompact(basePayload({
      messages: [{
        role: 'user',
        content: 'This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\nMore detail follows.',
      }],
    })),
    'auto-continue',
  );
});

test('deriveAnthropicInitiator distinguishes mixed user turns from tool_result-only agent turns', () => {
  assertEquals(deriveAnthropicInitiator([{
    role: 'user',
    content: [
      { type: 'tool_result', tool_use_id: 't_1', content: [{ type: 'text', text: 'result' }] },
      { type: 'text', text: 'follow-up question' },
    ],
  }]), 'user');

  assertEquals(deriveAnthropicInitiator([{
    role: 'user',
    content: [
      { type: 'tool_result', tool_use_id: 't_1', content: [{ type: 'text', text: 'result' }] },
    ],
  }]), 'agent');
});

test('anthropicMessagesHaveImage detects images nested inside tool_result.content', () => {
  assertEquals(anthropicMessagesHaveImage([{
    role: 'user',
    content: [{
      type: 'tool_result',
      tool_use_id: 'toolu_image',
      content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }],
    }],
  }]), true);
});

test('normalizeCopilotAnthropicBeta synthesizes interleaved thinking only without caller beta intent and pairs context_management', () => {
  const withThinking = basePayload({ thinking: { type: 'enabled', budget_tokens: 1024 } });
  assertEquals(normalizeCopilotAnthropicBeta([], withThinking), ['interleaved-thinking-2025-05-14']);
  assertEquals(normalizeCopilotAnthropicBeta(['context-1m-2025-08-07'], withThinking), []);

  const withContextManagement = { ...basePayload(), context_management: { edits: [] } } as AnthropicMessagesPayload;
  assertEquals(
    normalizeCopilotAnthropicBeta(['interleaved-thinking-2025-05-14'], withContextManagement),
    ['interleaved-thinking-2025-05-14', 'context-management-2025-06-27'],
  );
});

test('deriveAnthropicMessagesHeaders preserves x-initiator: agent on compact and auto-continue turns and handles Claude Code proxy carve-out', async () => {
  const autoContinuePayload = basePayload({
    messages: [{
      role: 'user',
      content: 'This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.',
    }],
  });
  const autoContinue = await deriveAnthropicMessagesHeaders({
    upstreamModelId: 'claude-sonnet-4-6',
    preMutationPayload: autoContinuePayload,
    wireBody: autoContinuePayload,
    anthropicBeta: [],
  });
  assertEquals(autoContinue.identity, 'vscode-chat');
  assertEquals(autoContinue.interactionType, undefined);
  assertEquals(getHeader(autoContinue.extraHeaders, 'x-initiator'), 'agent');

  // Missing session_id keeps standard vscode-chat identity without x-interaction-id.
  const partialMeta = basePayload({ metadata: { user_id: JSON.stringify({ device_id: 'dev-1' }) } });
  const partial = await deriveAnthropicMessagesHeaders({
    upstreamModelId: 'claude-sonnet-4-6',
    preMutationPayload: partialMeta,
    wireBody: partialMeta,
    anthropicBeta: [],
  });
  assertEquals(partial.identity, 'vscode-chat');
  assertEquals(hasHeader(partial.extraHeaders, 'x-interaction-id'), false);

  // session_id alone still threads x-interaction-id while keeping vscode-chat identity.
  const sessOnly = basePayload({ metadata: { user_id: JSON.stringify({ session_id: 'sess-alone' }) } });
  const sessOnlyResult = await deriveAnthropicMessagesHeaders({
    upstreamModelId: 'claude-sonnet-4-6',
    preMutationPayload: sessOnly,
    wireBody: sessOnly,
    anthropicBeta: [],
  });
  assertEquals(sessOnlyResult.identity, 'vscode-chat');
  assertEquals(getHeader(sessOnlyResult.extraHeaders, 'x-interaction-id'), '19be0c9e-9a65-43eb-be80-efb2770d4510');

  // claude-opus-4-8 skips claude-code-proxy identity (WAF 403 carve-out) but keeps x-interaction-id.
  const opus48Payload = basePayload({ metadata: { user_id: JSON.stringify({ device_id: 'dev-1', session_id: 'sess-1' }) } });
  const opus48 = await deriveAnthropicMessagesHeaders({
    upstreamModelId: 'claude-opus-4-8',
    preMutationPayload: opus48Payload,
    wireBody: opus48Payload,
    anthropicBeta: [],
  });
  assertEquals(opus48.identity, 'vscode-chat');
  assertEquals(getHeader(opus48.extraHeaders, 'x-interaction-id'), 'abe633f3-a47a-4758-974e-abe9160daf36');
});
