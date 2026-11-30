import { test } from 'vitest';

import { createCompressImages } from '../../../../../src/pipelines/chat/openai-chat-completions/stages/compress-images.ts';
import { createCopilotRuntime } from '../../../../../src/runtime.ts';
import { inspectPipeline, type StageFixture } from '../../../inspect.ts';
import type { ImageProcessor } from '@floway-dev/platform';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import { assert, assertEquals, stubUpstreamModel } from '@floway-dev/test-utils';

const fixedProcessor: ImageProcessor = {
  compressToWebp: () => Promise.resolve(new Uint8Array([1, 2, 3])),
};

const invocation = (payload: OpenAIChatCompletionsPayloadEx): StageFixture<'openaiChatCompletions'> => ({
  payload,
  headers: new Headers(),
  model: stubUpstreamModel({ endpoints: { openaiChatCompletions: {} } }),
});

const imageUrl = (payload: OpenAIChatCompletionsPayloadEx): string => {
  const content = payload.messages[0]?.content;
  if (!Array.isArray(content)) return '';
  const part = content.find(p => p.type === 'image_url');
  return part?.type === 'image_url' ? part.image_url.url : '';
};

test('rewrites a base64 image_url data URL to a WebP data URL', async () => {
  const runtime = createCopilotRuntime({ imageProcessor: fixedProcessor });
  const stage = createCompressImages(runtime);

  const textPart = { type: 'text' as const, text: 'look' };
  const imagePart = { type: 'image_url' as const, image_url: { url: 'data:image/png;base64,AAAA', detail: 'high' as const } };
  const untouchedMessage = { role: 'user' as const, content: [{ type: 'image_url' as const, image_url: { url: 'https://example.com/cat.png' } }] };
  const payload: OpenAIChatCompletionsPayloadEx = {
    model: 'gpt-test',
    messages: [
      { role: 'user', content: [textPart, imagePart] },
      untouchedMessage,
    ],
  };

  const ctx = await inspectPipeline(
    'openaiChatCompletions',
    h => h.space.compose('test.chatCompressImages', {
      entry: h.entry,
      exit: h.exit,
      stages: [h.verifyCanary, stage, h.injectCanary],
      ending: h.ending,
    }),
    invocation(payload),
  );

  assertEquals(imageUrl(ctx.payload), 'data:image/webp;base64,AQID');
  assertEquals(imageUrl(payload), 'data:image/png;base64,AAAA');
  assert(ctx.payload !== payload);
  assert(ctx.payload.messages !== payload.messages);
  assert(ctx.payload.messages[0] !== payload.messages[0]);
  assert(ctx.payload.messages[1] === untouchedMessage);
  const rewritten = ctx.payload.messages[0]?.content;
  if (!Array.isArray(rewritten)) throw new Error('expected rewritten multipart content');
  assert(rewritten !== payload.messages[0]?.content);
  assert(rewritten[0] === textPart);
  assert(rewritten[1] !== imagePart);
  if (rewritten[1]?.type !== 'image_url') throw new Error('expected rewritten image part');
  assert(rewritten[1].image_url !== imagePart.image_url);
  assertEquals(rewritten[1].image_url.detail, 'high');
});
