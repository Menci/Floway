import { azureAnthropicMessagesUrl } from '../../../../endpoint.ts';
import { decodeJsonBody, formatAnthropicError, parseAzureResult, serializeJsonBody } from '../../../common/lib/http.ts';
import { createAzureDialStage } from '../../../common/stages/dial.ts';
import type { Result } from '@floway-dev/pipeline';
import {
  decodeAnthropicMessagesCountTokensResult,
  type AnthropicMessagesCountTokensResult,
} from '@floway-dev/protocols/anthropic-messages';

const decodeCountTokensResult = (
  bytes: Uint8Array,
  { status }: { status: number },
): Result<AnthropicMessagesCountTokensResult | null, Error> =>
  status === 204 || status === 205
    ? { ok: true, value: null }
    : decodeJsonBody(bytes, decodeAnthropicMessagesCountTokensResult);

export const dialAzureAnthropicMessagesCountTokens = createAzureDialStage<'anthropicMessagesCountTokens'>({
  name: 'azure.anthropicMessagesCountTokens.dial',
  surface: 'anthropic',
  prepare: ({ endpoint, model, payload }) => ({
    url: azureAnthropicMessagesUrl(endpoint, '/v1/messages/count_tokens'),
    ...serializeJsonBody({ ...payload, model: model.upstreamModelId }),
    state: undefined,
  }),
  parse: ({ http, failure, scope }) =>
    parseAzureResult(http, failure, scope, decodeCountTokensResult, formatAnthropicError),
});
