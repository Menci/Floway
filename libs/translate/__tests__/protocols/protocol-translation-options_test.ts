import { describe, expect, test } from 'vitest';

import {
  routeAnthropicMessagesViaOpenAIChatCompletions,
  routeOpenAIChatCompletionsViaGeminiGenerateContent,
} from '../../src/index.ts';
import { createTestSidecarCodec } from '../round-trip/sidecar-codec.ts';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import { SKIP_THOUGHT_SIGNATURE_VALIDATOR } from '@floway-dev/protocols/gemini-generate-content';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';

const codec = createTestSidecarCodec();

describe('protocol-specific target and translation options', () => {
  test('openaiChatCompletionsToolResultMedia switches between hoist-to-user and inline tool media', async () => {
    const request: AnthropicMessagesPayload = {
      max_tokens: 1024,
      stream: true,
      messages: [
        { role: 'user', content: 'inspect image' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'call_1', name: 'snap', input: {} }] },
        {
          role: 'user',
          content: [{
            type: 'tool_result',
            tool_use_id: 'call_1',
            content: [
              { type: 'text', text: 'captured' },
              { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } },
            ],
          }],
        },
      ],
    };

    const hoisted = await routeAnthropicMessagesViaOpenAIChatCompletions(request, {
      sidecarCodec: codec,
      openaiChatCompletionsToolResultMedia: 'hoist-to-user',
    });
    expect(hoisted.type).toBe('trip');
    if (hoisted.type === 'trip') {
      const toolMsg = hoisted.target.messages.find(m => m.role === 'tool');
      expect(toolMsg?.content).toBe('captured');
      const trailingUser = hoisted.target.messages.at(-1);
      expect(trailingUser?.role).toBe('user');
      expect(Array.isArray(trailingUser?.content) && trailingUser.content.some(p => p.type === 'image_url')).toBe(true);
    }

    const inlined = await routeAnthropicMessagesViaOpenAIChatCompletions(request, {
      sidecarCodec: codec,
      openaiChatCompletionsToolResultMedia: 'inline',
    });
    expect(inlined.type).toBe('trip');
    if (inlined.type === 'trip') {
      const toolMsg = inlined.target.messages.find(m => m.role === 'tool');
      expect(Array.isArray(toolMsg?.content) && toolMsg.content.some(p => p.type === 'image_url')).toBe(true);
      expect(inlined.target.messages.at(-1)?.role).toBe('tool');
    }
  });

  test('geminiGenerateContentMissingThoughtSignature attaches skip sentinel or omits thoughtSignature on translated tool calls', async () => {
    const request: OpenAIChatCompletionsPayloadEx = {
      stream: true,
      messages: [
        { role: 'user', content: 'run' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'fn', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'c1', content: '{"ok":true}' },
      ],
    };

    const omitted = await routeOpenAIChatCompletionsViaGeminiGenerateContent(request, {
      sidecarCodec: codec,
      geminiGenerateContentMissingThoughtSignature: 'omit',
    });
    expect(omitted.type).toBe('trip');
    if (omitted.type === 'trip') {
      const callPart = omitted.target.contents.find(c => c.role === 'model')?.parts?.[0];
      expect(callPart?.functionCall?.name).toBe('fn');
      expect(callPart?.thoughtSignature).toBeUndefined();
    }

    const sentinel = await routeOpenAIChatCompletionsViaGeminiGenerateContent(request, {
      sidecarCodec: codec,
      geminiGenerateContentMissingThoughtSignature: 'skip-sentinel',
    });
    expect(sentinel.type).toBe('trip');
    if (sentinel.type === 'trip') {
      const callPart = sentinel.target.contents.find(c => c.role === 'model')?.parts?.[0];
      expect(callPart?.thoughtSignature).toBe(SKIP_THOUGHT_SIGNATURE_VALIDATOR);
    }
  });
});
