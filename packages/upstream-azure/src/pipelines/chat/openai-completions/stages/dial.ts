import { azureOpenAIUrl } from '../../../../endpoint.ts';
import { decodeJsonBody, parseAzureResult, parseAzureStream, serializeJsonBody } from '../../../common/lib/http.ts';
import { createAzureDialStage } from '../../../common/stages/dial.ts';
import { decodeOpenAICompletionsResult, decodeOpenAICompletionsStream } from '@floway-dev/protocols/openai-completions';

export const dialAzureOpenAICompletions = createAzureDialStage<'openaiCompletions', { readonly stream: boolean }>({
  name: 'azure.openaiCompletions.dial',
  prepare: ({ endpoint, model, payload }) => ({
    url: azureOpenAIUrl(endpoint, '/completions'),
    ...serializeJsonBody({ ...payload, model: model.upstreamModelId }),
    state: { stream: payload.stream === true },
  }),
  parse: ({ http, failure, state, scope }) =>
    state.stream
      ? parseAzureStream(http, failure, scope, decodeOpenAICompletionsStream)
      : parseAzureResult(http, failure, scope, bytes => decodeJsonBody(bytes, decodeOpenAICompletionsResult)),
});
