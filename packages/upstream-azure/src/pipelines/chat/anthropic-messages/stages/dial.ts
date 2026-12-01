import { azureAnthropicMessagesUrl } from '../../../../endpoint.ts';
import { formatAnthropicError, parseAzureStream, serializeJsonBody } from '../../../common/lib/http.ts';
import { createAzureDialStage } from '../../../common/stages/dial.ts';
import { decodeAnthropicMessagesStream } from '@floway-dev/protocols/anthropic-messages';

export const dialAzureAnthropicMessages = createAzureDialStage<'anthropicMessages'>({
  name: 'azure.anthropicMessages.dial',
  surface: 'anthropic',
  prepare: ({ endpoint, model, payload }) => ({
    url: azureAnthropicMessagesUrl(endpoint, '/v1/messages'),
    ...serializeJsonBody({ ...payload, stream: true, model: model.upstreamModelId }),
    state: undefined,
  }),
  parse: ({ http, failure, scope }) =>
    parseAzureStream(http, failure, scope, decodeAnthropicMessagesStream, formatAnthropicError),
});
