import { test } from 'vitest';

import {
  compressResponsesInlineImages,
  deriveResponsesHeaders,
  fillEmptyNamespaceDescriptions,
  stripImageGenerationFromPayload,
  stripServiceTier,
} from '../../../../../src/pipelines/chat/openai-responses/lib/payload.ts';
import { getHeader } from '@floway-dev/pipeline';
import type { ImageProcessor } from '@floway-dev/platform';
import type {
  CanonicalOpenAIResponsesInputItem,
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesInputContent,
  OpenAIResponsesInputImage,
  OpenAIResponsesToolOutputContent,
} from '@floway-dev/protocols/openai-responses';
import { assert, assertEquals } from '@floway-dev/test-utils';

const fixedProcessor: ImageProcessor = {
  compressToWebp: () => Promise.resolve(new Uint8Array([1, 2, 3])),
};

const imageUrlOf = (item: CanonicalOpenAIResponsesInputItem): string | null | undefined => {
  const content = item.type === 'message'
    ? item.content
    : item.type === 'function_call_output' || item.type === 'custom_tool_call_output' ? item.output : undefined;
  return Array.isArray(content) ? content.find(part => part.type === 'input_image')?.image_url : undefined;
};

const contentContainers = {
  message: (content: OpenAIResponsesInputContent[]): CanonicalOpenAIResponsesInputItem => ({ type: 'message', role: 'user', content }),
  function_output: (output: OpenAIResponsesToolOutputContent[]): CanonicalOpenAIResponsesInputItem => ({ type: 'function_call_output', call_id: 'call_function', output }),
};

test.each(Object.entries(contentContainers))('compressResponsesInlineImages compresses inline images copy-on-write in %s', async (_name, wrap) => {
  const textPart = { type: 'input_text' as const, text: 'look' };
  const imagePart: OpenAIResponsesInputImage = { type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'auto' };
  const sourceItem = wrap([textPart, imagePart]);
  const untouchedItem: CanonicalOpenAIResponsesInputItem = { type: 'function_call', call_id: 'call_unchanged', name: 'noop', arguments: '{}', status: 'completed' };
  const input: CanonicalOpenAIResponsesInputItem[] = [sourceItem, untouchedItem];

  const rewritten = await compressResponsesInlineImages(input, 'gpt-test', fixedProcessor);
  assertEquals(imageUrlOf(rewritten[0]!), 'data:image/webp;base64,AQID');
  assertEquals(imageUrlOf(sourceItem), 'data:image/png;base64,AAAA');
  assert(rewritten !== input);
  assert(rewritten[0] !== sourceItem);
  assert(rewritten[1] === untouchedItem);
});

test('compressResponsesInlineImages deduplicates identical data URLs and skips re-encoding on re-entry', async () => {
  let calls = 0;
  const processor: ImageProcessor = {
    compressToWebp: () => {
      calls += 1;
      return Promise.resolve(new Uint8Array([1, 2, 3]));
    },
  };

  const first = await compressResponsesInlineImages([
    {
      type: 'message',
      role: 'user',
      content: [
        { type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'auto' },
        { type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'auto' },
      ],
    },
    {
      type: 'function_call_output',
      call_id: 'call_1',
      output: [{ type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'high' }],
    },
    {
      type: 'custom_tool_call_output',
      call_id: 'call_custom',
      output: [{ type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'high' }],
    },
    {
      type: 'message',
      role: 'user',
      content: [{ type: 'input_image', image_url: 'data:image/png;base64,BBBB', detail: 'auto' }],
    },
  ], 'gpt-test', processor);
  assertEquals(calls, 2);

  // Re-entry with the compressed output skips re-encoding.
  const second = await compressResponsesInlineImages(first, 'gpt-test', processor);
  assertEquals(calls, 2);
  assertEquals(imageUrlOf(second[0]!), 'data:image/webp;base64,AQID');
});

test('fillEmptyNamespaceDescriptions fills empty namespace descriptions and preserves non-empty ones', () => {
  const describedNamespace = {
    type: 'namespace' as const,
    name: 'collaboration',
    description: 'Tools for spawning and managing sub-agents.',
    tools: [{ type: 'function' as const, name: 'spawn_agent', description: 'Spawn an agent.' }],
  };
  const result = fillEmptyNamespaceDescriptions({
    input: [{
      type: 'additional_tools',
      role: 'developer',
      tools: [
        {
          type: 'namespace',
          name: 'functions',
          description: '',
          tools: [{ type: 'custom', name: 'exec', description: 'Execute code.' }],
        },
        describedNamespace,
      ],
    }],
  });
  const [item] = result.input;
  if (item?.type !== 'additional_tools') throw new Error('expected additional_tools');
  assertEquals(item.tools, [
    {
      type: 'namespace',
      name: 'functions',
      description: 'Tools in the functions namespace.',
      tools: [{ type: 'custom', name: 'exec', description: 'Execute code.' }],
    },
    describedNamespace,
  ]);
});

test('stripServiceTier removes service_tier unconditionally', () => {
  const payload: CanonicalOpenAIResponsesPayload = { input: [], service_tier: 'priority' };
  const stripped = stripServiceTier(payload);
  assertEquals('service_tier' in stripped, false);
});

test('stripImageGenerationFromPayload strips image_generation tools and adjusts tool_choice safely', () => {
  const forced: CanonicalOpenAIResponsesPayload = {
    input: [{
      type: 'additional_tools', role: 'developer',
      tools: [
        { type: 'image_generation' },
        { type: 'function', name: 'lookup', parameters: {} },
      ],
    }],
    tool_choice: { type: 'image_generation' },
  };
  const forcedResult = stripImageGenerationFromPayload(forced);
  assertEquals(forcedResult.tool_choice, 'none');
  const forcedItem = forcedResult.input[0]!;
  assert(forcedItem.type === 'additional_tools');
  assertEquals(forcedItem.tools, [{ type: 'function', name: 'lookup', parameters: {} }]);

  const allowedAuto: CanonicalOpenAIResponsesPayload = {
    input: [{
      type: 'additional_tools', role: 'developer',
      tools: [
        { type: 'image_generation' },
        { type: 'function', name: 'lookup', parameters: {} },
      ],
    }],
    tool_choice: { type: 'allowed_tools', mode: 'auto', tools: [{ type: 'image_generation' }] },
  };
  assertEquals(stripImageGenerationFromPayload(allowedAuto).tool_choice, 'none');

  const allowedRequired: CanonicalOpenAIResponsesPayload = {
    input: [{
      type: 'additional_tools', role: 'developer',
      tools: [
        { type: 'image_generation' },
        { type: 'function', name: 'lookup', parameters: {} },
      ],
    }],
    tool_choice: {
      type: 'allowed_tools', mode: 'required',
      tools: [{ type: 'image_generation' }, { type: 'function', name: 'lookup' }],
    },
  };
  assertEquals(stripImageGenerationFromPayload(allowedRequired).tool_choice, {
    type: 'allowed_tools',
    mode: 'required',
    tools: [{ type: 'function', name: 'lookup' }],
  });
});

test('deriveResponsesHeaders derives x-initiator and copilot-vision-request across message and tool outputs', () => {
  const devHeaders = deriveResponsesHeaders([{
    type: 'message',
    role: 'developer',
    content: [{ type: 'input_text', text: 'hello' }],
  }]);
  assertEquals(getHeader(devHeaders, 'x-initiator'), 'user');
  assertEquals(getHeader(devHeaders, 'copilot-vision-request'), undefined);

  const fnOutputHeaders = deriveResponsesHeaders([{
    type: 'function_call_output',
    call_id: 'call_1',
    output: [{ type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'auto' }],
  }]);
  assertEquals(getHeader(fnOutputHeaders, 'x-initiator'), 'agent');
  assertEquals(getHeader(fnOutputHeaders, 'copilot-vision-request'), 'true');

  const assistantHeaders = deriveResponsesHeaders([{
    type: 'message',
    role: 'assistant',
    content: [{ type: 'output_text', text: 'previous answer' }],
  }]);
  assertEquals(getHeader(assistantHeaders, 'x-initiator'), 'agent');
});
