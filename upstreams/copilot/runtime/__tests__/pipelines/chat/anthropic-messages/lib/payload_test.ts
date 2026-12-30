import { expect, test } from 'vitest';

import {
  applyTopLevelCacheControl,
  claudeImageCaps,
  compressAnthropicInlineImages,
  omitThinkingTextFromEvent,
  promoteAnthropicThinkingDisplay,
  resolveAnthropicMessagesDownstreamThinkingDisplay,
  stripCacheControlExtensions,
  stripEagerInputStreaming,
  stripKnownSpeed,
  stripSafeguards,
} from '../../../../../src/pipelines/chat/anthropic-messages/lib/payload.ts';
import {
  createLazyText,
  encodeBase64,
  isLazyText,
  type LazyTextBlobStore,
  type TextValue,
} from '@floway-dev/json-shared';
import type { ImageDimensions, ImageProcessor } from '@floway-dev/platform';
import type {
  AnthropicMessagesImageBlock,
  AnthropicMessagesPayload,
  AnthropicMessagesToolResultBlock,
} from '@floway-dev/protocols/anthropic-messages';
import { assert, assertEquals } from '@floway-dev/test-utils';

const spyProcessor = (): { processor: ImageProcessor; inputs: Uint8Array[]; targets: (ImageDimensions | null)[] } => {
  const inputs: Uint8Array[] = [];
  const targets: (ImageDimensions | null)[] = [];
  const processor: ImageProcessor = {
    compressToWebp(input, target) {
      inputs.push(input);
      targets.push(target);
      return Promise.resolve(new Uint8Array([1, 2, 3]));
    },
  };
  return { processor, inputs, targets };
};

const pngHeaderBase64 = ({ width, height }: ImageDimensions): string => {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  bytes.set([0x00, 0x00, 0x00, 0x0d], 8);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  bytes.set([0x08, 0x02, 0x00, 0x00, 0x00], 24);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
};

test('compressAnthropicInlineImages recompresses images copy-on-write across all message roles and nested tool_result.content', async () => {
  const { processor } = spyProcessor();
  const outerText = { type: 'text' as const, text: 'before tool result' };
  const innerText = { type: 'text' as const, text: 'screenshot' };
  const nestedImage: AnthropicMessagesImageBlock = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } };
  const systemImage: AnthropicMessagesImageBlock = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'BBBB' } };
  const toolResult: AnthropicMessagesToolResultBlock = {
    type: 'tool_result',
    tool_use_id: 'toolu_image',
    content: [innerText, nestedImage],
  };
  const untouchedMessage = { role: 'assistant' as const, content: 'unchanged' };
  const body: AnthropicMessagesPayload = {
    max_tokens: 10,
    messages: [
      { role: 'user', content: [outerText, toolResult] },
      { role: 'system', content: [systemImage] },
      untouchedMessage,
    ],
  };

  const result = await compressAnthropicInlineImages(body, 'claude-sonnet-4-6', processor);

  const rewrittenUser = result.messages[0]!.content;
  if (!Array.isArray(rewrittenUser)) throw new Error('expected user array content');
  const rewrittenToolResult = rewrittenUser[1];
  if (rewrittenToolResult?.type !== 'tool_result' || !Array.isArray(rewrittenToolResult.content)) {
    throw new Error('expected rewritten tool_result');
  }
  const rewrittenNested = rewrittenToolResult.content[1];
  if (rewrittenNested?.type !== 'image' || rewrittenNested.source.type !== 'base64') {
    throw new Error('expected rewritten nested image');
  }
  assertEquals(rewrittenNested.source.media_type, 'image/webp');
  assertEquals(rewrittenNested.source.data, 'AQID');
  assertEquals(nestedImage.source.type === 'base64' ? nestedImage.source.media_type : null, 'image/png');

  const rewrittenSystem = result.messages[1]!.content;
  if (!Array.isArray(rewrittenSystem) || rewrittenSystem[0]?.type !== 'image' || rewrittenSystem[0].source.type !== 'base64') {
    throw new Error('expected rewritten system image');
  }
  assertEquals(rewrittenSystem[0].source.media_type, 'image/webp');
  assertEquals(rewrittenSystem[0].source.data, 'AQID');
  assertEquals(systemImage.source.type === 'base64' ? systemImage.source.media_type : null, 'image/png');

  assert(result !== body);
  assert(result.messages[2] === untouchedMessage);
  assert(rewrittenUser[0] === outerText);
  assert(rewrittenToolResult.content[0] === innerText);
});

test('claudeImageCaps selects 2576px high-res cap for all Claude >= 4.7 families across dash, dot, and whole-number spellings', async () => {
  const highRes = { maxLongEdge: 2576, maxArea: 3_588_000 };
  const standard = { maxLongEdge: 1568, maxArea: 1_176_000 };

  for (const id of [
    'claude-opus-4-7',
    'claude-opus-4-8',
    'claude-opus-4.7',
    'claude-opus-4.7-high',
    'claude-opus-4-7-20260219',
    'claude-opus-5',
    'claude-opus-5-5',
    'claude-opus-5-6',
    'claude-sonnet-5',
    'claude-sonnet-5-6',
    'claude-haiku-5-5',
    'claude-fable-5-2',
  ]) {
    assertEquals(claudeImageCaps(id), highRes);
  }
  for (const id of ['claude-opus-4-6', 'claude-opus-4.6', 'claude-opus-4-20250514', 'claude-sonnet-4-6', 'claude-haiku-4-5']) {
    assertEquals(claudeImageCaps(id), standard);
  }

  const source = { width: 3000, height: 3000 };
  const targetFor = async (modelId: string): Promise<ImageDimensions | null> => {
    const { processor, targets } = spyProcessor();
    await compressAnthropicInlineImages({
      max_tokens: 10,
      messages: [{
        role: 'user',
        content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: pngHeaderBase64(source) } }],
      }],
    }, modelId, processor);
    return targets[0] ?? null;
  };
  assertEquals(await targetFor('claude-opus-4-7'), { width: 1894, height: 1894 });
  assertEquals(await targetFor('claude-sonnet-5-6'), { width: 1894, height: 1894 });
  assertEquals(await targetFor('claude-opus-4-6'), { width: 1084, height: 1084 });
});

test('resolveAnthropicMessagesDownstreamThinkingDisplay defaults >= 4.7 (including whole-number Claude 5) to omitted and older models to summarized', () => {
  const adaptive = { thinking: { type: 'adaptive' as const } };
  for (const id of ['claude-opus-4.7-1m-internal', 'claude-opus-4-7-20260219', 'claude-opus-4-8', 'claude-opus-5', 'claude-sonnet-5', 'claude-opus-5-6', 'claude-sonnet-5-6']) {
    assertEquals(resolveAnthropicMessagesDownstreamThinkingDisplay(adaptive, id), 'omitted');
  }
  for (const id of ['claude-opus-4.6', 'claude-opus-4-20250514', 'gpt-5.2']) {
    assertEquals(resolveAnthropicMessagesDownstreamThinkingDisplay(adaptive, id), 'summarized');
  }
});

test('promoteAnthropicThinkingDisplay overrides omitted to summarized while preserving full, and omitThinkingTextFromEvent clears thinking text while keeping signatures', () => {
  const omitted = promoteAnthropicThinkingDisplay({
    max_tokens: 128,
    messages: [{ role: 'user', content: 'hi' }],
    thinking: { type: 'adaptive', display: 'omitted' },
  }, 'claude-opus-4-7');
  assertEquals(omitted.shouldExposeOmitted, true);
  assertEquals(omitted.body.thinking && 'display' in omitted.body.thinking ? omitted.body.thinking.display : undefined, 'summarized');

  const full = promoteAnthropicThinkingDisplay({
    max_tokens: 128,
    messages: [{ role: 'user', content: 'hi' }],
    thinking: { type: 'adaptive', display: 'full' },
  }, 'claude-opus-4-7');
  assertEquals(full.shouldExposeOmitted, false);
  assertEquals(full.body.thinking && 'display' in full.body.thinking ? full.body.thinking.display : undefined, 'full');

  assertEquals(omitThinkingTextFromEvent({
    type: 'content_block_start',
    index: 0,
    content_block: { signature: '', type: 'thinking', thinking: 'summary prefix' },
  }), {
    type: 'content_block_start',
    index: 0,
    content_block: { signature: '', type: 'thinking', thinking: '' },
  });
  assertEquals(omitThinkingTextFromEvent({
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'thinking_delta', thinking: 'summary body' },
  }), undefined);
  assertEquals(omitThinkingTextFromEvent({
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'signature_delta', signature: 'sig_unchanged' },
  }), {
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'signature_delta', signature: 'sig_unchanged' },
  });
});

test('stripKnownSpeed strips fast and standard while forwarding unknown speed values verbatim', () => {
  const standard = stripKnownSpeed({
    max_tokens: 128,
    messages: [{ role: 'user', content: 'hi' }],
    speed: 'standard' as AnthropicMessagesPayload['speed'],
  });
  assertEquals('speed' in standard.body, false);
  assertEquals(standard.stampFast, false);

  const fast = stripKnownSpeed({
    max_tokens: 128,
    messages: [{ role: 'user', content: 'hi' }],
    speed: 'fast',
  });
  assertEquals('speed' in fast.body, false);
  assertEquals(fast.stampFast, true);

  const unknown = stripKnownSpeed({
    max_tokens: 128,
    messages: [{ role: 'user', content: 'hi' }],
    speed: 'turbo' as AnthropicMessagesPayload['speed'],
  });
  assertEquals(unknown.body.speed, 'turbo');
  assertEquals(unknown.stampFast, false);
});

test('applyTopLevelCacheControl ports root marker onto last cacheable block, respects explicit markers, and skips trailing thinking blocks', () => {
  const ported = applyTopLevelCacheControl({
    max_tokens: 10,
    cache_control: { type: 'ephemeral' },
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'first' }] },
      { role: 'assistant', content: [{ signature: '', type: 'thinking', thinking: 'pondering' }] },
    ],
  } as AnthropicMessagesPayload);
  assertEquals((ported as { cache_control?: unknown }).cache_control, undefined);
  assertEquals(ported.messages[0]!.content, [{ type: 'text', text: 'first', cache_control: { type: 'ephemeral' } }]);
  assertEquals(ported.messages[1]!.content, [{ signature: '', type: 'thinking', thinking: 'pondering' }]);

  const explicit = { type: 'ephemeral', ttl: '1h' } as { type: 'ephemeral' };
  const preserved = applyTopLevelCacheControl({
    max_tokens: 10,
    cache_control: { type: 'ephemeral' },
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi', cache_control: explicit }] }],
  } as AnthropicMessagesPayload);
  assertEquals((preserved as { cache_control?: unknown }).cache_control, undefined);
  assertEquals(preserved.messages[0]!.content, [{ type: 'text', text: 'hi', cache_control: explicit }]);
});

test('stripCacheControlExtensions strips scope and ttl across system, tools, messages, and nested tool_result.content', () => {
  const stripped = stripCacheControlExtensions({
    max_tokens: 10,
    system: [
      { type: 'text', text: 'sys', cache_control: { type: 'ephemeral', ttl: '1h', scope: 'system' } as { type: 'ephemeral' } },
    ],
    tools: [
      { name: 't', input_schema: { type: 'object' }, cache_control: { type: 'ephemeral', ttl: '1h' } as { type: 'ephemeral' } },
    ],
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'q', cache_control: { type: 'ephemeral', scope: 'session' } as { type: 'ephemeral' } },
        ],
      },
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'u1', name: 't', input: {}, cache_control: { type: 'ephemeral', ttl: '5m' } as { type: 'ephemeral' } },
        ],
      },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'u1',
            cache_control: { type: 'ephemeral', ttl: '1h', scope: 'session' } as { type: 'ephemeral' },
            content: [
              { type: 'text', text: 'nested ok', cache_control: { type: 'ephemeral', ttl: '1h', scope: 'session' } as { type: 'ephemeral' } },
            ],
          },
        ],
      },
    ],
  });

  assertEquals(stripped.system, [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } }]);
  assertEquals(stripped.tools, [{ name: 't', input_schema: { type: 'object' }, cache_control: { type: 'ephemeral' } }]);
  assertEquals(stripped.messages[0]!.content, [{ type: 'text', text: 'q', cache_control: { type: 'ephemeral' } }]);
  assertEquals(stripped.messages[1]!.content, [{ type: 'tool_use', id: 'u1', name: 't', input: {}, cache_control: { type: 'ephemeral' } }]);
  assertEquals(stripped.messages[2]!.content, [{
    type: 'tool_result',
    tool_use_id: 'u1',
    cache_control: { type: 'ephemeral' },
    content: [{ type: 'text', text: 'nested ok', cache_control: { type: 'ephemeral' } }],
  }]);
});

test('stripEagerInputStreaming strips eager_input_streaming from tools copy-on-write', () => {
  const keepTool = { name: 'keep', input_schema: { type: 'object' as const } };
  const payload: AnthropicMessagesPayload = {
    max_tokens: 10,
    messages: [{ role: 'user', content: 'hi' }],
    tools: [
      keepTool,
      { name: 'streamed', input_schema: { type: 'object' }, eager_input_streaming: true },
    ],
  };
  const result = stripEagerInputStreaming(payload);
  assert(result.tools?.[0] === keepTool);
  assertEquals(result.tools?.[1], { name: 'streamed', input_schema: { type: 'object' } });
});

test('stripSafeguards strips top-level safeguards copy-on-write and preserves payloads without it', () => {
  const withoutSafeguards: AnthropicMessagesPayload = {
    max_tokens: 10,
    messages: [{ role: 'user', content: 'hi' }],
  };
  assert(stripSafeguards(withoutSafeguards) === withoutSafeguards);

  const withSafeguards = {
    max_tokens: 10,
    messages: [{ role: 'user' as const, content: 'hi' }],
    safeguards: [{ type: 'dangerous_tool_use', classifier_context: { v: 1, permission_mode: 'auto' } }],
  } as AnthropicMessagesPayload;
  const stripped = stripSafeguards(withSafeguards);
  assert(stripped !== withSafeguards);
  assertEquals('safeguards' in stripped, false);
  assertEquals('safeguards' in withSafeguards, true);
});

test('compressAnthropicInlineImages unspills LazyText base64 images via fileStore and applyTopLevelCacheControl wraps LazyText message content', async () => {
  const rawBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
  const base64 = encodeBase64(rawBytes);
  const fileKey = 'blobs/anthropic-img.bin';
  const fileStore: LazyTextBlobStore = {
    get: async key => (key === fileKey ? rawBytes : null),
    getStream: async key => (key === fileKey
      ? new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(rawBytes);
            controller.close();
          },
        })
      : null),
  };
  const lazyImageData = createLazyText([{
    kind: 'blob',
    blob: {
      fileKey,
      encoding: 'base64-binary',
      rawByteLength: rawBytes.byteLength,
      textByteLength: base64.length,
      jsonEscapedByteLength: base64.length,
    },
  }]);

  const { processor } = spyProcessor();
  const payload: AnthropicMessagesPayload<TextValue> = {
    max_tokens: 10,
    messages: [{
      role: 'user',
      content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: lazyImageData } }],
    }],
  };

  await expect(compressAnthropicInlineImages(payload, 'claude-sonnet-4-6', processor))
    .rejects.toThrow('Cannot unspill LazyText without a fileStore');

  const compressed = await compressAnthropicInlineImages(payload, 'claude-sonnet-4-6', processor, fileStore);
  const blocks = compressed.messages[0]!.content;
  if (!Array.isArray(blocks) || blocks[0]?.type !== 'image' || blocks[0].source.type !== 'base64') {
    throw new Error('expected compressed base64 image block');
  }
  assertEquals(blocks[0].source.media_type, 'image/webp');
  assertEquals(blocks[0].source.data, 'AQID');

  const lazyText = createLazyText([{
    kind: 'blob',
    blob: {
      fileKey: 'blobs/anthropic-text.txt',
      encoding: 'utf8',
      rawByteLength: 5,
      textByteLength: 5,
      jsonEscapedByteLength: 5,
    },
  }]);
  const ported = applyTopLevelCacheControl({
    max_tokens: 10,
    cache_control: { type: 'ephemeral' },
    messages: [{ role: 'user', content: lazyText }],
  } as AnthropicMessagesPayload<TextValue>);
  const portedContent = ported.messages[0]!.content;
  if (!Array.isArray(portedContent) || portedContent[0]?.type !== 'text') {
    throw new Error('expected text block array after porting cache_control');
  }
  expect(isLazyText(portedContent[0].text)).toBe(true);
  assertEquals(portedContent[0].cache_control, { type: 'ephemeral' });
});
