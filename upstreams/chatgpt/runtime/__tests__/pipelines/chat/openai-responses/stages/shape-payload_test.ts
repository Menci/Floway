import { describe, expect, test } from 'vitest';

import { chatgptOpenAIResponsesShapePayloadStage } from '../../../../../src/pipelines/chat/openai-responses/stages/shape-payload.ts';
import type { ChatGPTResponsesRequestContext } from '../../../../../src/pipelines/common/lib/codex-request.ts';
import { chatgptResponsesContextSpace } from '../../../../../src/pipelines/index.ts';
import type { TextValue } from '@floway-dev/json-shared';
import {
  compose,
  defineTerminal,
  required,
} from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import { runPipeline } from '@floway-dev/test-utils';
import { protocolOpSpaces } from '@floway-dev/upstream';
import { stubUpstreamServices } from '@floway-dev/upstream/testing';

const makeContext = (responsesLite: boolean): ChatGPTResponsesRequestContext => ({
  identity: {
    installationId: 'dev-1',
    sessionId: 'sess-1',
    threadId: 'thread-1',
    clientRequestId: 'req-1',
    turnId: 'turn-1',
    windowId: 'thread-1:0',
  },
  clientMetadata: {},
  turnMetadata: { body: '{}', header: '{}' },
  responsesLite,
});

const runShape = async (
  payload: CanonicalOpenAIResponsesPayload<TextValue>,
  responsesLite: boolean,
): Promise<CanonicalOpenAIResponsesPayload<TextValue>> => {
  let observed: CanonicalOpenAIResponsesPayload<TextValue> | undefined;

  const pipeline = compose({
    name: 'test:chatgpt-shape-payload',
    spaces: [protocolOpSpaces.openaiResponses, chatgptResponsesContextSpace],
    request: { payload: required, 'chatgpt.responsesContext': required },
    response: {},
    stages: [
      chatgptOpenAIResponsesShapePayloadStage,
      defineTerminal({
        name: 'test:capture-payload',
        request: { payload: required<CanonicalOpenAIResponsesPayload<TextValue>>() },
        response: {},
        execute: async req => {
          observed = req.payload;
          return {};
        },
      }),
    ],
  });

  await runPipeline(
    pipeline,
    { payload, 'chatgpt.responsesContext': makeContext(responsesLite) },
    stubUpstreamServices(),
  );

  if (observed === undefined) throw new Error('expected shaped payload');
  return observed;
};

describe('chatgptOpenAIResponsesShapePayloadStage', () => {
  test('strips unsupported fields and injects default instructions on Standard models only', async () => {
    expect(chatgptOpenAIResponsesShapePayloadStage.name).toBe('chatgpt:shape-openai-responses-payload');

    const std = await runShape({
      input: [{ type: 'message', role: 'user', content: 'hi' }],
      temperature: 0.7,
      max_output_tokens: 512,
    }, false);
    expect(std.instructions).toBe("You're a helpful assistant.");
    expect('temperature' in std).toBe(false);
    expect('max_output_tokens' in std).toBe(false);

    const lite = await runShape({
      input: [{ type: 'message', role: 'user', content: 'hi' }],
      temperature: 0.7,
    }, true);
    expect(lite.instructions).toBeUndefined();
    expect('temperature' in lite).toBe(false);
  });
});
