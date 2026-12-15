import { describe, expect, test } from 'vitest';

import { chatgptOpenAIResponsesShapePayloadStage } from '../../../../../src/pipelines/chat/openai-responses/stages/shape-payload.ts';
import type { ChatGPTResponsesRequestContext } from '../../../../../src/pipelines/common/lib/codex-request.ts';
import { chatgptResponsesContextSpace } from '../../../../../src/pipelines/index.ts';
import {
  compose,
  defineTerminal,
  optional,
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
  clientTurnMetadata: null,
  responsesLite,
});

const runShape = async (
  payload: CanonicalOpenAIResponsesPayload,
  responsesLite: boolean,
) => {
  let observed: CanonicalOpenAIResponsesPayload | undefined;

  const pipeline = compose({
    name: 'test:chatgpt-shape-payload',
    spaces: [protocolOpSpaces.openaiResponses, chatgptResponsesContextSpace],
    request: { 'payload.unspilled': required, 'chatgpt.responsesContext': required },
    response: { response: optional },
    stages: [
      chatgptOpenAIResponsesShapePayloadStage,
      defineTerminal({
        name: 'test:capture-payload',
        request: { 'payload.unspilled': required<CanonicalOpenAIResponsesPayload>() },
        response: {},
        execute: async req => {
          observed = req['payload.unspilled'];
          return {};
        },
      }),
    ],
  });

  const result = await runPipeline(
    pipeline,
    { 'payload.unspilled': payload, 'chatgpt.responsesContext': makeContext(responsesLite) },
    stubUpstreamServices(),
  );

  return { observed, response: result.response.response };
};

describe('chatgptOpenAIResponsesShapePayloadStage', () => {
  test.each(['ultra', 'persistent'])('rejects raw %s in both Responses effort locations before the next stage', async effort => {
    const top = await runShape({ input: [], reasoning: { effort } }, false);
    const nested = await runShape({
      reasoning: { effort: 'high' },
      input: [
        { type: 'configuration_update', reasoning: { effort: 'high' } },
        { type: 'configuration_update', reasoning: { effort } },
      ],
    }, true);
    for (const [result, param] of [[top, 'reasoning.effort'], [nested, 'input[1].reasoning.effort']] as const) {
      expect(result.observed).toBeUndefined();
      expect(result.response).toMatchObject({
        ok: false,
        error: { kind: 'protocol', head: { status: 400 }, error: { error: { type: 'invalid_request_error', param } } },
      });
    }
  });

  test('passes resolved and unknown wire efforts through unchanged', async () => {
    const payload: CanonicalOpenAIResponsesPayload = {
      reasoning: { effort: 'future' },
      input: [
        { type: 'configuration_update', reasoning: { effort: 'disabled' } },
        { type: 'configuration_update', reasoning: { effort: 'future' } },
        { type: 'message', role: 'user', content: 'persistent' },
      ],
    };
    expect((await runShape(payload, true)).observed).toEqual(payload);
  });

  test('strips unsupported fields and injects default instructions on Standard models only', async () => {
    expect(chatgptOpenAIResponsesShapePayloadStage.name).toBe('chatgpt:shape-openai-responses-payload');

    const { observed: std } = await runShape({
      input: [{ type: 'message', role: 'user', content: 'hi' }],
      temperature: 0.7,
      max_output_tokens: 512,
    }, false);
    if (std === undefined) throw new Error('expected shaped Standard payload');
    expect(std.instructions).toBe("You're a helpful assistant.");
    expect('temperature' in std).toBe(false);
    expect('max_output_tokens' in std).toBe(false);

    const { observed: lite } = await runShape({
      input: [{ type: 'message', role: 'user', content: 'hi' }],
      temperature: 0.7,
    }, true);
    if (lite === undefined) throw new Error('expected shaped Lite payload');
    expect(lite.instructions).toBeUndefined();
    expect('temperature' in lite).toBe(false);
  });
});
