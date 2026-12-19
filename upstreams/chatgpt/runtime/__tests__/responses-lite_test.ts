import { describe, expect, test } from 'vitest';

import { encodeChatGPTResponsesLiteRequest } from '../src/responses-lite.ts';
import type {
  CanonicalOpenAIResponsesInputItem,
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesInputAdditionalToolsItem,
  OpenAIResponsesTool,
} from '@floway-dev/protocols/openai-responses';

const requestBody = (overrides: Partial<CanonicalOpenAIResponsesPayload> = {}): CanonicalOpenAIResponsesPayload => ({
  input: [{ type: 'message', role: 'user', content: 'hello' }],
  ...overrides,
});
const functionTool = (name: string): Extract<OpenAIResponsesTool, { type: 'function' }> => ({
  type: 'function', name, parameters: { type: 'object' },
});
const customTool = (name: string): Extract<OpenAIResponsesTool, { type: 'custom' }> => ({ type: 'custom', name });
const additionalTools = (id: string, tools: OpenAIResponsesTool[]): OpenAIResponsesInputAdditionalToolsItem => ({
  type: 'additional_tools', role: 'developer', id, tools,
});
const itemId = (item: CanonicalOpenAIResponsesInputItem | undefined): string | null | undefined =>
  item !== undefined && 'id' in item ? item.id : undefined;

describe('Codex Responses Lite request encoding', () => {
  test('encodes only top-level tools and instructions into a new prefix', () => {
    const originalCarrier = additionalTools('at_caller', [customTool('later')]);
    const body = requestBody({
      tools: [functionTool('read'), customTool('shell'), { type: 'namespace', name: 'database', description: 'Database tools', tools: [customTool('query')] }],
      instructions: 'Base instructions',
      input: [
        { type: 'message', role: 'user', content: 'Read a file.' },
        originalCarrier,
        { type: 'message', role: 'user', content: 'Now use the later tool.' },
      ],
      parallel_tool_calls: true,
      reasoning: { effort: 'high' },
    });
    const original = structuredClone(body);
    const encoded = encodeChatGPTResponsesLiteRequest(body, 'thread');

    expect(encoded.body).not.toHaveProperty('tools');
    expect(encoded.body).not.toHaveProperty('instructions');
    expect(encoded.body.input[0]).toMatchObject({
      type: 'additional_tools', role: 'developer', id: expect.stringMatching(/^at_[0-9a-f-]{36}$/),
      tools: [
        { type: 'namespace', name: 'functions', description: '', tools: [functionTool('read'), customTool('shell')] },
        body.tools![2],
      ],
    });
    expect(encoded.body.input[1]).toMatchObject({
      type: 'message', role: 'developer', id: expect.stringMatching(/^msg_[0-9a-f-]{36}$/),
      content: [{ type: 'input_text', text: 'Base instructions' }],
      internal_chat_message_metadata_passthrough: { content_item_kinds: ['model.base_instructions'] },
    });
    expect(encoded.body.input.slice(2)).toEqual(body.input);
    expect(encoded.body.input[3]).toBe(originalCarrier);
    expect(encoded.body.parallel_tool_calls).toBe(false);
    expect(encoded.body.reasoning).toEqual({ effort: 'high', context: 'all_turns' });
    expect(encoded.movedFields).toEqual({ tools: body.tools, instructions: body.instructions });
    expect(body).toEqual(original);
  });

  test('keeps generated IDs stable for one thread and isolates changed instructions', () => {
    const body = requestBody({ tools: [functionTool('read')], instructions: 'First rules' });
    const first = encodeChatGPTResponsesLiteRequest(body, 'thread-a');
    const retry = encodeChatGPTResponsesLiteRequest(body, 'thread-a');
    const changed = encodeChatGPTResponsesLiteRequest({ ...body, instructions: 'Changed rules' }, 'thread-a');
    const otherThread = encodeChatGPTResponsesLiteRequest(body, 'thread-b');

    expect(retry.body.input.slice(0, 2)).toEqual(first.body.input.slice(0, 2));
    expect(itemId(changed.body.input[0])).toBe(itemId(first.body.input[0]));
    expect(itemId(changed.body.input[1])).not.toBe(itemId(first.body.input[1]));
    expect(itemId(otherThread.body.input[0])).not.toBe(itemId(first.body.input[0]));
  });

  test('strips image detail only from message and callable-output content', () => {
    const image = { type: 'input_image' as const, image_url: 'data:image/png;base64,x', detail: 'high' as const };
    const schemaImage = { type: 'input_image', detail: 'schema-value' };
    const metadataImage = { type: 'input_image', detail: 'metadata-value' };
    const message = {
      type: 'message' as const, role: 'user' as const, content: [image],
      internal_chat_message_metadata_passthrough: { image: metadataImage },
    };
    const encoded = encodeChatGPTResponsesLiteRequest(requestBody({
      input: [message, { type: 'function_call_output', call_id: 'c1', output: [image] }],
      tools: [{ ...functionTool('inspect'), parameters: { examples: [schemaImage] } }],
    }), 'thread');

    expect(encoded.body.input[1]).toEqual({ ...message, content: [{ type: 'input_image', image_url: image.image_url }] });
    expect(encoded.body.input[2]).toMatchObject({ output: [{ type: 'input_image', image_url: image.image_url }] });
    expect(encoded.body.input[0]).toMatchObject({ tools: [{ tools: [{ parameters: { examples: [schemaImage] } }] }] });
    expect(image.detail).toBe('high');
  });

  test('skips prepending a redundant empty additional_tools item when input already has one and body.tools is absent (Q8)', () => {
    const existingCarrier = additionalTools('at_existing', [customTool('shell')]);
    const userTurn = { type: 'message' as const, role: 'user' as const, content: 'hi' };

    const withInstructions = encodeChatGPTResponsesLiteRequest(requestBody({
      instructions: 'Base instructions',
      input: [existingCarrier, userTurn],
    }), 'thread');
    expect(withInstructions.body.input).toHaveLength(3);
    expect(withInstructions.body.input[0]).toMatchObject({
      type: 'message',
      role: 'developer',
      content: [{ type: 'input_text', text: 'Base instructions' }],
      internal_chat_message_metadata_passthrough: { content_item_kinds: ['model.base_instructions'] },
    });
    expect(withInstructions.body.input[1]).toBe(existingCarrier);
    expect(withInstructions.body.input[2]).toEqual(userTurn);
    expect(withInstructions.movedFields).toEqual({ instructions: 'Base instructions' });

    const withoutInstructions = encodeChatGPTResponsesLiteRequest(requestBody({
      input: [existingCarrier, userTurn],
    }), 'thread');
    expect(withoutInstructions.body.input).toEqual([existingCarrier, userTurn]);
    expect(withoutInstructions.movedFields).toEqual({});
  });
});
