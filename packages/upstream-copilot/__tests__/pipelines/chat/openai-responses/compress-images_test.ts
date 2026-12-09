import { test } from 'vitest';

import { createCompressImagesStage } from '../../../../src/pipelines/chat/openai-responses/stages/compress-images.ts';
import { runCopilotStage } from '../../stage-harness.ts';
import type { ImageProcessor } from '@floway-dev/platform';
import type {
  CanonicalOpenAIResponsesInputItem,
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesAssistantInputContent,
  OpenAIResponsesInputContent,
  OpenAIResponsesInputImage,
  OpenAIResponsesToolOutputContent,
} from '@floway-dev/protocols/openai-responses';
import { assert, assertEquals } from '@floway-dev/test-utils';
import { stubUpstreamServices } from '@floway-dev/upstream/testing';

const compressImagesStage = createCompressImagesStage('openaiResponses');

const fixedProcessor: ImageProcessor = {
  compressToWebp: () => Promise.resolve(new Uint8Array([1, 2, 3])),
};

const contentContainers = {
  message: (content: OpenAIResponsesInputContent[]): CanonicalOpenAIResponsesInputItem => ({ type: 'message', role: 'user', content }),
  function_output: (output: OpenAIResponsesToolOutputContent[]): CanonicalOpenAIResponsesInputItem => ({ type: 'function_call_output', call_id: 'call_function', output }),
};

const imageUrlOf = (item: CanonicalOpenAIResponsesInputItem): string | null | undefined => {
  const content = item.type === 'message'
    ? item.content
    : item.type === 'function_call_output' || item.type === 'custom_tool_call_output' ? item.output : undefined;
  return Array.isArray(content) ? content.find(part => part.type === 'input_image')?.image_url : undefined;
};

const contentOf = (item: CanonicalOpenAIResponsesInputItem): string | OpenAIResponsesAssistantInputContent[] | undefined =>
  item.type === 'message'
    ? item.content
    : item.type === 'function_call_output' || item.type === 'custom_tool_call_output' ? item.output : undefined;

test.each(Object.entries(contentContainers))('compresses inline images in %s using scope.services.imageProcessor', async (_name, wrap) => {
  const textPart = { type: 'input_text' as const, text: 'look' };
  const imagePart: OpenAIResponsesInputImage = { type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'auto' };
  const sourceItem = wrap([textPart, imagePart]);
  const untouchedItem: CanonicalOpenAIResponsesInputItem = { type: 'function_call', call_id: 'call_unchanged', name: 'noop', arguments: '{}', status: 'completed' };
  const payload: CanonicalOpenAIResponsesPayload = {
    model: 'gpt-test',
    input: [sourceItem, untouchedItem],
  };

  const { forwardedPayload } = await runCopilotStage({
    op: 'openaiResponses',
    stage: compressImagesStage,
    payload,
    services: stubUpstreamServices({ imageProcessor: fixedProcessor }),
  });

  assertEquals(imageUrlOf(forwardedPayload.input[0]), 'data:image/webp;base64,AQID');
  assertEquals(imageUrlOf(sourceItem), 'data:image/png;base64,AAAA');
  assert(forwardedPayload !== payload);
  assert(forwardedPayload.input !== payload.input);
  assert(forwardedPayload.input[0] !== sourceItem);
  assert(forwardedPayload.input[1] === untouchedItem);
  const rewrittenContent = contentOf(forwardedPayload.input[0]);
  const sourceContent = contentOf(sourceItem);
  if (!Array.isArray(rewrittenContent) || !Array.isArray(sourceContent)) throw new Error('expected multipart OpenAI Responses content');
  assert(rewrittenContent !== sourceContent);
  assert(rewrittenContent[0] === textPart);
  assert(rewrittenContent[1] !== imagePart);
});

test('compresses each unique inline image only once when the same data URL appears multiple times', async () => {
  let calls = 0;
  const services = stubUpstreamServices({
    imageProcessor: {
      compressToWebp: () => {
        calls += 1;
        return Promise.resolve(new Uint8Array([1, 2, 3]));
      },
    },
  });

  await runCopilotStage({
    op: 'openaiResponses',
    stage: compressImagesStage,
    payload: {
      model: 'gpt-test',
      input: [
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
      ],
    },
    services,
  });

  // Two unique data URLs across five targets → exactly two compress calls.
  assertEquals(calls, 2);
});

test('reuses its compressed image when the same attempt payload is retried', async () => {
  let calls = 0;
  const services = stubUpstreamServices({
    imageProcessor: {
      compressToWebp: () => {
        calls += 1;
        return Promise.resolve(new Uint8Array([1, 2, 3]));
      },
    },
  });

  const first = await runCopilotStage({
    op: 'openaiResponses',
    stage: compressImagesStage,
    payload: {
      model: 'gpt-test',
      input: [{
        type: 'message',
        role: 'user',
        content: [{ type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'auto' }],
      }],
    },
    services,
  });

  const second = await runCopilotStage({
    op: 'openaiResponses',
    stage: compressImagesStage,
    payload: first.forwardedPayload,
    services,
  });

  assertEquals(calls, 1);
  assertEquals(imageUrlOf(second.forwardedPayload.input[0]), 'data:image/webp;base64,AQID');

  const third = await runCopilotStage({
    op: 'openaiResponses',
    stage: compressImagesStage,
    payload: {
      ...second.forwardedPayload,
      input: [{
        type: 'message',
        role: 'user',
        content: [{ type: 'input_image', image_url: 'data:image/png;base64,BBBB', detail: 'auto' }],
      }],
    },
    services,
  });

  assertEquals(calls, 2);
  assertEquals(imageUrlOf(third.forwardedPayload.input[0]), 'data:image/webp;base64,AQID');
});
