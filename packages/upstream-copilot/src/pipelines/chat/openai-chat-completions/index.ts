import { rawModelFor } from '../../../models.ts';
import { composeCopilotBespokePipeline, defineCopilotOpFacts } from '../../dispatch.ts';
import { abortOnToolArgumentWhitespaceStage } from './stages/abort-on-tool-argument-whitespace.ts';
import { attachCacheControlMarkersStage } from './stages/attach-cache-control-markers.ts';
import { compressImagesStage } from './stages/compress-images.ts';
import { setInitiatorHeaderStage } from './stages/set-initiator-header.ts';
import { setVisionHeaderStage } from './stages/set-vision-header.ts';
import { required } from '@floway-dev/pipeline';
import { decodeOpenAIChatCompletionsStream, type OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import { encodeJsonBody } from '@floway-dev/upstream';

const chatReasoningEffort = (body: OpenAIChatCompletionsPayloadEx): string | undefined =>
  body.reasoning_effort && body.reasoning_effort !== 'none' ? body.reasoning_effort : undefined;

const space = defineCopilotOpFacts<'openaiChatCompletions'>();

const selectChatVariantStage = space.defineStage({
  name: 'copilot:openai-chat-completions:select-variant',
  through: {
    request: {
      needs: { model: required, payload: required },
      provides: { 'copilot.rawModelId': required, 'copilot.headers': required },
    },
  },
  execute: async (facts, scope) => {
    // No accelerated-lane hint here on purpose. Copilot's /chat/completions
    // accepts `service_tier` only to ignore it, answering
    // `service_tier: "default"` even on a request that carried `priority`.
    // Selecting a `-fast` raw variant from this entry point would have GitHub
    // charge us the fast rates while the response reports the base tier, which
    // is the one combination our billing cannot see through.
    const rawModel = rawModelFor(facts.model, 'openaiChatCompletions', {
      reasoningEffort: chatReasoningEffort(facts.payload),
    });

    return await scope.next({
      ...facts,
      'copilot.rawModelId': rawModel.id,
      'copilot.headers': [],
    });
  },
});

// Order matters: payload-mutating stages run first so the header stages see
// the final outgoing payload, then the header stages populate `copilot.headers`
// for the upstream call.
export const copilotOpenAIChatCompletionsPipeline = composeCopilotBespokePipeline({
  op: 'openaiChatCompletions',
  name: 'copilot:openai-chat-completions',
  before: [
    selectChatVariantStage,
    compressImagesStage,
    abortOnToolArgumentWhitespaceStage,
    attachCacheControlMarkersStage,
    setInitiatorHeaderStage,
    setVisionHeaderStage,
  ],
  buildRequest: ({ payload, rawModelId }) => ({
    path: '/chat/completions',
    contentType: 'application/json',
    body: encodeJsonBody({ ...payload, model: rawModelId, stream: true }),
  }),
  response: {
    mode: 'stream',
    decode: (bytes, signal, { payload }) =>
      decodeOpenAIChatCompletionsStream(bytes, { signal, expectedChoices: payload.n ?? 1 }),
  },
});
