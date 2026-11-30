import { azureOpenAIUrl } from '../../../../endpoint.ts';
import { parseAzureStream, serializeJsonBody } from '../../../common/lib/http.ts';
import { createAzureDialStage } from '../../../common/stages/dial.ts';
import { decodeOpenAIChatCompletionsStream } from '@floway-dev/protocols/openai-chat-completions';

export const dialAzureOpenAIChatCompletions = createAzureDialStage<'openaiChatCompletions'>({
  name: 'azure.openaiChatCompletions.dial',
  prepare: ({ endpoint, model, payload }) => ({
    url: azureOpenAIUrl(endpoint, '/chat/completions'),
    ...serializeJsonBody({ ...payload, stream: true, model: model.upstreamModelId }),
    state: undefined,
  }),
  parse: ({ http, failure, scope }) =>
    parseAzureStream(http, failure, scope, decodeOpenAIChatCompletionsStream),
});
