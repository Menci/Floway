import { describe, expect, test } from 'vitest';

import { compressAnthropicInlineImages } from '../../../../../src/pipelines/chat/anthropic-messages/lib/payload.ts';
import { createCopilotCompressImagesStage } from '../../../../../src/pipelines/chat/common/stages/compress-images.ts';
import { compressChatCompletionsInlineImages } from '../../../../../src/pipelines/chat/openai-chat-completions/lib/payload.ts';
import { compressResponsesPayload } from '../../../../../src/pipelines/chat/openai-responses/lib/payload.ts';
import { stubCopilotServices } from '../../../../helpers.ts';
import { compose, defineTerminal, required } from '@floway-dev/pipeline';
import type { ImageProcessor } from '@floway-dev/platform';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import type { TextValue } from '@floway-dev/protocols/common';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import { runPipeline } from '@floway-dev/test-utils';
import {
  protocolOpSpaces,
  UPSTREAM_ANTHROPIC_REQUEST,
  UPSTREAM_REQUEST,
  upstreamSpace,
} from '@floway-dev/upstream';
import { stubUpstreamModel, stubUpstreamSnapshot } from '@floway-dev/upstream/testing';

const stubProcessor: ImageProcessor = {
  compressToWebp: () => Promise.resolve(new Uint8Array([1, 2, 3])),
};

describe('createCopilotCompressImagesStage', () => {
  test('recompresses inline OpenAI Responses input_image parts via services.imageProcessor', async () => {
    const stage = createCopilotCompressImagesStage({
      name: 'copilot:openai-responses:compress-images',
      compress: compressResponsesPayload,
    });
    expect(stage.name).toBe('copilot:openai-responses:compress-images');

    let downstreamPayload: CanonicalOpenAIResponsesPayload<TextValue> | undefined;
    const pipeline = compose({
      name: 'test:copilot-compress-openai-responses-images',
      spaces: [upstreamSpace, protocolOpSpaces.openaiResponses],
      request: UPSTREAM_REQUEST,
      response: {},
      stages: [
        stage,
        defineTerminal({
          name: 'test:capture',
          request: { payload: required<CanonicalOpenAIResponsesPayload<TextValue>>() },
          response: {},
          execute: async req => {
            downstreamPayload = req.payload;
            return {};
          },
        }),
      ],
    });

    await runPipeline(
      pipeline,
      {
        upstream: stubUpstreamSnapshot({ kind: 'copilot' }),
        model: stubUpstreamModel({ upstreamModelId: 'gpt-5.4' }),
        payload: {
          input: [{
            type: 'message',
            role: 'user',
            content: [{ type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'auto' }],
          }],
        },
      },
      stubCopilotServices({ imageProcessor: stubProcessor }),
    );

    const first = downstreamPayload?.input[0];
    if (first?.type !== 'message' || !Array.isArray(first.content) || first.content[0]?.type !== 'input_image') {
      throw new Error('expected compressed input_image');
    }
    expect(first.content[0].image_url).toBe('data:image/webp;base64,AQID');
  });

  test('recompresses inline OpenAI Chat Completions image_url parts via services.imageProcessor', async () => {
    const stage = createCopilotCompressImagesStage({
      name: 'copilot:openai-chat-completions:compress-images',
      compress: compressChatCompletionsInlineImages,
    });
    expect(stage.name).toBe('copilot:openai-chat-completions:compress-images');

    let downstreamPayload: OpenAIChatCompletionsPayloadEx<TextValue> | undefined;
    const pipeline = compose({
      name: 'test:copilot-chat-completions-compress-images',
      spaces: [upstreamSpace, protocolOpSpaces.openaiChatCompletions],
      request: UPSTREAM_REQUEST,
      response: {},
      stages: [
        stage,
        defineTerminal({
          name: 'test:capture',
          request: { payload: required<OpenAIChatCompletionsPayloadEx<TextValue>>() },
          response: {},
          execute: async req => {
            downstreamPayload = req.payload;
            return {};
          },
        }),
      ],
    });

    await runPipeline(
      pipeline,
      {
        upstream: stubUpstreamSnapshot({ kind: 'copilot' }),
        model: stubUpstreamModel({ upstreamModelId: 'gpt-test' }),
        payload: {
          messages: [{
            role: 'user',
            content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }],
          }],
        },
      },
      stubCopilotServices({ imageProcessor: stubProcessor }),
    );

    const content = downstreamPayload?.messages[0]?.content;
    if (!Array.isArray(content) || content[0]?.type !== 'image_url') {
      throw new Error('expected compressed image_url part');
    }
    expect(content[0].image_url.url).toBe('data:image/webp;base64,AQID');
  });

  test('recompresses inline Anthropic base64 image blocks via services.imageProcessor', async () => {
    const stage = createCopilotCompressImagesStage({
      name: 'copilot:anthropic-messages:compress-images',
      compress: compressAnthropicInlineImages,
    });
    expect(stage.name).toBe('copilot:anthropic-messages:compress-images');

    let downstreamPayload: AnthropicMessagesPayload<TextValue> | undefined;
    const pipeline = compose({
      name: 'test:copilot-compress-anthropic-images',
      spaces: [upstreamSpace, protocolOpSpaces.anthropicMessagesCountTokens],
      request: UPSTREAM_ANTHROPIC_REQUEST,
      response: {},
      stages: [
        stage,
        defineTerminal({
          name: 'test:capture',
          request: { payload: required<AnthropicMessagesPayload<TextValue>>() },
          response: {},
          execute: async req => {
            downstreamPayload = req.payload;
            return {};
          },
        }),
      ],
    });

    await runPipeline(
      pipeline,
      {
        upstream: stubUpstreamSnapshot({ kind: 'copilot' }),
        model: stubUpstreamModel({ upstreamModelId: 'claude-opus-4.7' }),
        payload: {
          max_tokens: 16,
          messages: [{
            role: 'user',
            content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }],
          }],
        },
        anthropicBeta: [],
      },
      stubCopilotServices({ imageProcessor: stubProcessor }),
    );

    const content = downstreamPayload?.messages[0]?.content;
    if (!Array.isArray(content) || content[0]?.type !== 'image' || content[0].source.type !== 'base64') {
      throw new Error('expected compressed base64 image block');
    }
    expect(content[0].source.media_type).toBe('image/webp');
    expect(content[0].source.data).toBe('AQID');
  });
});
