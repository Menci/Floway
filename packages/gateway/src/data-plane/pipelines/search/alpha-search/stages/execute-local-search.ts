import type { GatewayServices } from '../../../common/index.ts';
import { executeLocalAlphaSearch } from '../lib/local-search.ts';
import {
  defineTerminal,
  required,
  service,
} from '@floway-dev/pipeline';
import type { OpenAIAlphaSearchPayload } from '@floway-dev/protocols/openai-alpha-search';
import type { ProtocolOperationResult } from '@floway-dev/upstream';

export const executeLocalAlphaSearchStage = defineTerminal({
  name: 'gateway:alpha-search:execute-local-search',
  services: service<GatewayServices>(),
  request: {
    payload: required<OpenAIAlphaSearchPayload>(),
  },
  response: {
    response: required<ProtocolOperationResult<'alphaSearch'>>(),
  },
  execute: async (req, scope) =>
    await executeLocalAlphaSearch(req.payload, scope.services, scope.signal),
});
