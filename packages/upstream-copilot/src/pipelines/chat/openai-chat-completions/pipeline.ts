import { abortOnChatToolArgumentWhitespaceStage } from './stages/abort-on-tool-argument-whitespace.ts';
import { compressOpenAIChatCompletionsImagesStage } from './stages/compress-images.ts';
import { shapeOpenAIChatCompletionsStage } from './stages/shape-request.ts';
import { copilotOperationFacts } from '../../common/facts.ts';
import { copilotBaseHeadersStage } from '../../common/stages/base-headers.ts';
import { createCopilotShapedDialStage } from '../../common/stages/shaped-dial.ts';
import {
  encodeJsonBody,
  httpTerminal,
  upstreamEntrySlots,
  upstreamExitSlots,
  type UpstreamPipeline,
} from '@floway-dev/upstream';

const dialOpenAIChatCompletionsStage = createCopilotShapedDialStage<'openaiChatCompletions'>({
  name: 'copilot:openai-chat-completions:dial',
  op: 'openaiChatCompletions',
  prepare: facts => {
    const { model: _ignored, ...wireBody } = facts.payload;
    return {
      ok: true,
      value: {
        path: '/chat/completions',
        headers: facts['http.headers'],
        contentType: 'application/json',
        body: encodeJsonBody({ ...wireBody, stream: true, model: facts['copilot.rawModelId'] }),
        usageModelKey: facts['copilot.rawModelId'],
      },
    };
  },
});

export const copilotOpenAIChatCompletionsPipeline: UpstreamPipeline<'openaiChatCompletions'> =
  copilotOperationFacts<'openaiChatCompletions'>().compose('copilot:openai-chat-completions', {
    entry: upstreamEntrySlots<'openaiChatCompletions'>(),
    exit: upstreamExitSlots<'openaiChatCompletions'>(),
    stages: [
      copilotBaseHeadersStage,
      shapeOpenAIChatCompletionsStage,
      compressOpenAIChatCompletionsImagesStage,
      abortOnChatToolArgumentWhitespaceStage,
      dialOpenAIChatCompletionsStage,
    ],
    ending: httpTerminal,
  });
