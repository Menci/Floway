import { composeCopilotBespokePipeline } from '../../dispatch.ts';
import { abortOnToolArgumentWhitespaceStage } from './stages/abort-on-tool-argument-whitespace.ts';
import { attachCacheControlMarkersStage } from './stages/attach-cache-control-markers.ts';
import { compressImagesStage } from './stages/compress-images.ts';
import { selectVariantStage } from './stages/select-variant.ts';
import { setInitiatorHeaderStage } from './stages/set-initiator-header.ts';
import { setVisionHeaderStage } from './stages/set-vision-header.ts';

// Order matters: payload-mutating stages run first so the header stages see
// the final outgoing payload, then the header stages populate `copilot.headers`
// for the upstream call.
export const copilotOpenAIChatCompletionsPipeline = composeCopilotBespokePipeline({
  op: 'openaiChatCompletions',
  name: 'copilot:openai-chat-completions',
  before: [
    selectVariantStage,
    compressImagesStage,
    abortOnToolArgumentWhitespaceStage,
    attachCacheControlMarkersStage,
    setInitiatorHeaderStage,
    setVisionHeaderStage,
  ],
  buildRequest: ({ payload, rawModelId }) => ({
    path: '/chat/completions',
    body: { kind: 'json', value: { ...payload, model: rawModelId, stream: true } },
  }),
});
