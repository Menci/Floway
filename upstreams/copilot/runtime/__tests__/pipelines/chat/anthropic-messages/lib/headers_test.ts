import { test } from 'vitest';

import { buildCopilotHeaders, CLAUDE_AGENT_USER_AGENT } from '../../../../../src/auth.ts';
import {
  anthropicMessagesHaveImage,
  applyAnthropicClaudeCodeIdentityHeaders,
  classifyAnthropicCompact,
  deriveAnthropicCountTokensWireHeaders,
  deriveAnthropicInitiator,
  deriveAnthropicMessagesWireHeaders,
  normalizeCopilotAnthropicBeta,
} from '../../../../../src/pipelines/chat/anthropic-messages/lib/headers.ts';
import { getHeader, hasHeader } from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import { createLazyText, type TextValue } from '@floway-dev/protocols/common';
import { assertEquals } from '@floway-dev/test-utils';

const COMPACT_LAST_MESSAGE_TEXT =
  'Your task is to create a detailed summary of the conversation so far.\n\n' +
  'CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.\n\n' +
  'Pending Tasks:\n- finish refactor\n\nCurrent Work:\n- reviewing diff';

const basePayload = (overrides: Partial<AnthropicMessagesPayload<TextValue>> = {}): AnthropicMessagesPayload<TextValue> => ({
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

test('deriveAnthropicMessagesWireHeaders and applyAnthropicClaudeCodeIdentityHeaders preserve compact/auto-continue initiator and Claude Code proxy carve-out', async () => {
  const autoContinuePayload = basePayload({
    messages: [{
      role: 'user',
      content: 'This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.',
    }],
  });
  const autoContinueHeaders = deriveAnthropicMessagesWireHeaders(autoContinuePayload, autoContinuePayload);
  assertEquals(getHeader(autoContinueHeaders, 'x-initiator'), 'agent');
  assertEquals(hasHeader(autoContinueHeaders, 'x-interaction-type'), false);

  const compactPayload = basePayload({ messages: [{ role: 'user', content: COMPACT_LAST_MESSAGE_TEXT }] });
  const compactHeaders = deriveAnthropicMessagesWireHeaders(compactPayload, compactPayload);
  assertEquals(getHeader(compactHeaders, 'x-initiator'), 'agent');
  assertEquals(getHeader(compactHeaders, 'x-interaction-type'), 'conversation-compaction');

  const countHeaders = deriveAnthropicCountTokensWireHeaders(basePayload({
    messages: [{
      role: 'user',
      content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }],
    }],
  }));
  assertEquals(getHeader(countHeaders, 'x-initiator'), 'user');
  assertEquals(getHeader(countHeaders, 'copilot-vision-request'), 'true');

  const baseAuthHeaders = buildCopilotHeaders('tok-test');

  // Missing session_id retains standard vscode-chat identity and omits x-interaction-id.
  const partial = await applyAnthropicClaudeCodeIdentityHeaders(
    baseAuthHeaders,
    'claude-sonnet-4-6',
    JSON.stringify({ device_id: 'dev-1' }),
  );
  assertEquals(getHeader(partial, 'copilot-integration-id'), 'vscode-chat');
  assertEquals(hasHeader(partial, 'x-interaction-id'), false);

  // session_id alone threads x-interaction-id while keeping vscode-chat identity.
  const sessOnly = await applyAnthropicClaudeCodeIdentityHeaders(
    baseAuthHeaders,
    'claude-sonnet-4-6',
    JSON.stringify({ session_id: 'sess-alone' }),
  );
  assertEquals(getHeader(sessOnly, 'copilot-integration-id'), 'vscode-chat');
  assertEquals(getHeader(sessOnly, 'x-interaction-id'), '19be0c9e-9a65-43eb-be80-efb2770d4510');

  // Eligible model with both identifiers switches to claude-code-proxy identity.
  const proxy = await applyAnthropicClaudeCodeIdentityHeaders(
    baseAuthHeaders,
    'claude-sonnet-4.6',
    JSON.stringify({ device_id: 'dev-1', session_id: 'sess-1' }),
  );
  assertEquals(hasHeader(proxy, 'copilot-integration-id'), false);
  assertEquals(getHeader(proxy, 'user-agent'), CLAUDE_AGENT_USER_AGENT);
  assertEquals(getHeader(proxy, 'openai-intent'), 'messages-proxy');
  assertEquals(getHeader(proxy, 'x-interaction-type'), 'messages-proxy');
  assertEquals(getHeader(proxy, 'x-interaction-id'), 'abe633f3-a47a-4758-974e-abe9160daf36');

  // claude-opus-4-8 (dash, dot, or variant spelling) keeps vscode-chat identity and x-interaction-id.
  for (const opus48Id of ['claude-opus-4-8', 'claude-opus-4.8', 'claude-opus-4.8-1m']) {
    const opus48 = await applyAnthropicClaudeCodeIdentityHeaders(
      baseAuthHeaders,
      opus48Id,
      JSON.stringify({ device_id: 'dev-1', session_id: 'sess-1' }),
    );
    assertEquals(getHeader(opus48, 'copilot-integration-id'), 'vscode-chat');
    assertEquals(getHeader(opus48, 'x-interaction-id'), 'abe633f3-a47a-4758-974e-abe9160daf36');
  }
});

test('deriveAnthropicMessagesWireHeaders handles LazyText message content and system blocks without throwing', () => {
  const lazy = createLazyText([{
    kind: 'blob',
    blob: {
      fileKey: 'blobs/hdr.txt',
      encoding: 'utf8',
      rawByteLength: 12,
      textByteLength: 12,
      jsonEscapedByteLength: 12,
      sha256: 'd'.repeat(64),
      jsonEscapedPolyHash: { hash: 3n, byteLength: 12 },
    },
  }]);

  const stringContentPayload = basePayload({
    system: [{ type: 'text', text: lazy }],
    messages: [{ role: 'user', content: lazy }],
  });
  const headers1 = deriveAnthropicMessagesWireHeaders(stringContentPayload, stringContentPayload);
  assertEquals(getHeader(headers1, 'x-initiator'), 'user');

  const blockContentPayload = basePayload({
    system: lazy,
    messages: [{ role: 'user', content: [{ type: 'text', text: lazy }] }],
  });
  const headers2 = deriveAnthropicMessagesWireHeaders(blockContentPayload, blockContentPayload);
  assertEquals(getHeader(headers2, 'x-initiator'), 'user');
});
