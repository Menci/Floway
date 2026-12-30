import { describe, expect, test } from 'vitest';

import {
  routeAnthropicMessagesViaGeminiGenerateContent,
  routeAnthropicMessagesViaOpenAIChatCompletions,
  routeOpenAIChatCompletionsViaAnthropicMessages,
  routeOpenAIChatCompletionsViaGeminiGenerateContent,
  type SidecarCodec,
} from '../../src/index.ts';
import {
  lowerAnthropicMessagesTopLevelUnionToolSchemas,
} from '../../src/lowering/index.ts';
import type {
  AnthropicMessagesPayload,
  AnthropicMessagesStreamEventEx,
} from '@floway-dev/protocols/anthropic-messages';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';

const codec: SidecarCodec = {
  encode: async payload => JSON.stringify(payload),
  decode: async encoded => JSON.parse(encoded) as unknown,
};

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
      expect(Array.isArray(toolMsg?.content)).toBe(true);
      expect(Array.isArray(toolMsg?.content) && toolMsg.content.some(p => p.type === 'image_url')).toBe(true);
      expect(inlined.target.messages.at(-1)?.role).toBe('tool');
    }
  });

  test('anthropicMessagesTopLevelUnionToolSchema honors envelope vs native across translation and same-protocol lowering', async () => {
    const unionSchema = {
      anyOf: [
        { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] },
        { type: 'object', properties: { b: { type: 'number' } }, required: ['b'] },
      ],
    };
    const chatRequest: OpenAIChatCompletionsPayloadEx = {
      stream: true,
      messages: [{ role: 'user', content: 'pick' }],
      tools: [{ type: 'function', function: { name: 'choose', parameters: unionSchema } }],
    };

    const envelopedTrip = await routeOpenAIChatCompletionsViaAnthropicMessages(chatRequest, {
      sidecarCodec: codec,
      anthropicMessagesTopLevelUnionToolSchema: 'envelope',
    });
    expect(envelopedTrip.type).toBe('trip');
    if (envelopedTrip.type === 'trip') {
      const schema = (envelopedTrip.target.tools?.[0] as { input_schema?: Record<string, unknown> })?.input_schema;
      expect(schema?.type).toBe('object');
      expect((schema?.properties as Record<string, unknown>)?.arguments).toBeDefined();
    }

    const nativeTrip = await routeOpenAIChatCompletionsViaAnthropicMessages(chatRequest, {
      sidecarCodec: codec,
      anthropicMessagesTopLevelUnionToolSchema: 'native',
    });
    expect(nativeTrip.type).toBe('trip');
    if (nativeTrip.type === 'trip') {
      const schema = (nativeTrip.target.tools?.[0] as { input_schema?: Record<string, unknown> })?.input_schema;
      expect(schema).toEqual(unionSchema);
    }

    // Same-protocol Anthropic Messages lowering wraps request + history and unwraps streamed deltas.
    const nativePayload: AnthropicMessagesPayload = {
      max_tokens: 1024,
      tools: [{ name: 'choose', input_schema: unionSchema as never }],
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_1', name: 'choose', input: { a: 'x' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'ok' }] },
      ],
    };
    const lowered = lowerAnthropicMessagesTopLevelUnionToolSchemas(nativePayload);
    expect(lowered.kind).toBe('rewritten');
    if (lowered.kind === 'rewritten') {
      const historyBlock = (lowered.payload.messages[1]!.content as { input?: unknown }[])[0]!;
      expect(historyBlock.input).toEqual({ arguments: { a: 'x' } });

      const restorer = lowered.createStreamRestorer();
      const events: AnthropicMessagesStreamEventEx[] = [
        { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_2', name: 'choose', input: {} } },
        { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"arguments":' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"b":42}}' } },
        { type: 'content_block_stop', index: 0 },
      ];
      const restored = events.flatMap(ev => restorer.push(ev));
      expect(restored).toEqual([
        { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_2', name: 'choose', input: {} } },
        { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"b":42}' } },
        { type: 'content_block_stop', index: 0 },
      ]);
    }
  });

  test('anthropicMessagesThinkingModeTranslation projects reasoning under auto, adaptive, budget-only, and effort-only', async () => {
    const effortReq: OpenAIChatCompletionsPayloadEx = {
      stream: true,
      reasoning_effort: 'high',
      messages: [{ role: 'user', content: 'think' }],
    };

    const adaptive = await routeOpenAIChatCompletionsViaAnthropicMessages(effortReq, {
      sidecarCodec: codec,
      anthropicMessagesThinkingModeTranslation: 'adaptive',
    });
    expect(adaptive.type === 'trip' && adaptive.target.thinking).toEqual({ type: 'adaptive' });
    expect(adaptive.type === 'trip' && adaptive.target.output_config).toEqual({ effort: 'high' });

    const budgetOnly = await routeOpenAIChatCompletionsViaAnthropicMessages(effortReq, {
      sidecarCodec: codec,
      anthropicMessagesThinkingModeTranslation: 'budget-only',
    });
    expect(budgetOnly.type === 'trip' && budgetOnly.target.thinking).toEqual({ type: 'enabled', budget_tokens: 32768 });
    expect(budgetOnly.type === 'trip' && budgetOnly.target.output_config).toBeUndefined();

    const effortOnly = await routeOpenAIChatCompletionsViaAnthropicMessages(effortReq, {
      sidecarCodec: codec,
      anthropicMessagesThinkingModeTranslation: 'effort-only',
    });
    expect(effortOnly.type === 'trip' && effortOnly.target.thinking).toBeUndefined();
    expect(effortOnly.type === 'trip' && effortOnly.target.output_config).toEqual({ effort: 'high' });
  });

  test('geminiGenerateContentThinkingControlStyle and geminiGenerateContentMissingThoughtSignature control Gemini translation output', async () => {
    const effortReq: OpenAIChatCompletionsPayloadEx = {
      stream: true,
      reasoning_effort: 'medium',
      messages: [
        { role: 'user', content: 'run' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'fn', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'c1', content: '{"ok":true}' },
      ],
    };

    const budgetTrip = await routeOpenAIChatCompletionsViaGeminiGenerateContent(effortReq, {
      sidecarCodec: codec,
      geminiGenerateContentThinkingControlStyle: 'budget',
      geminiGenerateContentMissingThoughtSignature: 'omit',
    });
    expect(budgetTrip.type).toBe('trip');
    if (budgetTrip.type === 'trip') {
      expect(budgetTrip.target.generationConfig?.thinkingConfig).toEqual({ thinkingBudget: 8192, includeThoughts: true });
      const callPart = budgetTrip.target.contents.find(c => c.role === 'model')?.parts?.[0];
      expect(callPart?.functionCall?.name).toBe('fn');
      expect(callPart?.thoughtSignature).toBeUndefined();
    }

    const anthBudgetReq: AnthropicMessagesPayload = {
      max_tokens: 4096,
      stream: true,
      thinking: { type: 'enabled', budget_tokens: 16000 },
      messages: [
        { role: 'user', content: 'run' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_1', name: 'fn', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: '{"ok":true}' }] },
      ],
    };
    const levelTrip = await routeAnthropicMessagesViaGeminiGenerateContent(anthBudgetReq, {
      sidecarCodec: codec,
      geminiGenerateContentThinkingControlStyle: 'level',
      geminiGenerateContentMissingThoughtSignature: 'skip-sentinel',
    });
    expect(levelTrip.type).toBe('trip');
    if (levelTrip.type === 'trip') {
      expect(levelTrip.target.generationConfig?.thinkingConfig).toEqual({ thinkingLevel: 'HIGH', includeThoughts: true });
      const callPart = levelTrip.target.contents.find(c => c.role === 'model')?.parts?.[0];
      expect(callPart?.thoughtSignature).toBe('skip_thought_signature_validator');
    }
  });
});
