import type { GatewayServices } from '../../../common/index.ts';
import { executeLocalAlphaSearch } from '../lib/local-search.ts';
import {
  defineTerminal,
  required,
  service,
  type Result,
} from '@floway-dev/pipeline';
import type { OpenAIAlphaSearchPayload } from '@floway-dev/protocols/openai-alpha-search';
import type {
  HttpResponseHead,
  HttpTransportFailure,
  ProtocolOperationError,
  ProtocolResponse,
} from '@floway-dev/upstream';

export const executeLocalAlphaSearchStage = defineTerminal({
  name: 'gateway:alpha-search:execute-local-search',
  services: service<GatewayServices>(),
  request: {
    payload: required<OpenAIAlphaSearchPayload>(),
  },
  response: {
    'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
    response: required<Result<ProtocolResponse<'alphaSearch'>, ProtocolOperationError<'alphaSearch'>>>(),
  },
  execute: async (req, scope) =>
    await executeLocalAlphaSearch(req.payload, scope.services, scope.signal),
});
