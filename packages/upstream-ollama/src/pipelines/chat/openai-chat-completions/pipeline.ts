import { renameOutputCapStage } from './stages/rename-output-cap.ts';
import { assertOllamaUpstreamRecord } from '../../../config.ts';
import { ollamaUrl } from '../../../fetch.ts';
import { ollamaRequestHeaders } from '../../common/lib/headers.ts';
import { ollamaActiveProbesStage } from '../../common/stages/active-probes.ts';
import {
  createHeaderFilterStage,
  createUpstreamDialStage,
  defaultParseResponseConfig,
  encodeJsonBody,
  httpTerminal,
  upstreamEntrySlots,
  upstreamExitSlots,
  upstreamOperationFacts,
  type UpstreamPipeline,
} from '@floway-dev/upstream';

export const ollamaOpenAIChatCompletionsPipeline: UpstreamPipeline<'openaiChatCompletions'> =
  upstreamOperationFacts<'openaiChatCompletions'>().compose('ollama:openaiChatCompletions', {
    entry: upstreamEntrySlots<'openaiChatCompletions'>(),
    exit: upstreamExitSlots<'openaiChatCompletions'>(),
    stages: [
      createHeaderFilterStage([], 'ollama:openaiChatCompletions:headers'),
      ollamaActiveProbesStage,
      renameOutputCapStage,
      createUpstreamDialStage<'openaiChatCompletions'>({
        name: 'ollama:openaiChatCompletions:dial',
        prepare: ({ upstream, model, payload }) => {
          const { config } = assertOllamaUpstreamRecord(upstream);
          return {
            ok: true,
            value: {
              url: ollamaUrl(config, '/v1/chat/completions'),
              headers: ollamaRequestHeaders(config, 'application/json'),
              body: encodeJsonBody({ ...payload, stream: true, model: model.upstreamModelId }),
            },
          };
        },
        parse: defaultParseResponseConfig('openaiChatCompletions'),
      }),
    ],
    ending: httpTerminal,
  });
