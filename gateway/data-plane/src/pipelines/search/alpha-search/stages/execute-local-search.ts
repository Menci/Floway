import type {
  GatewayCoreOutput,
  GatewayServices,
} from '../../../common/index.ts';
import {
  isOpenAISearchOperation,
  parseOpenAISearchCommands,
} from '../../../common/lib/openai-search/commands.ts';
import { renderAlphaSearchOutput } from '../../../common/lib/openai-search/render.ts';
import { openAISearchRequestOptions } from '../../../common/lib/openai-search/settings.ts';
import {
  defineTerminal,
  required,
  service,
} from '@floway-dev/pipeline';
import type { OpenAIAlphaSearchPayload } from '@floway-dev/protocols/openai-alpha-search';
import {
  abortedError,
  operationOk,
  type ProtocolOperationResult,
} from '@floway-dev/upstream';

const jsonOkResponse = (body: Record<string, unknown>): GatewayCoreOutput<'alphaSearch'> => ({
  response: operationOk(
    { status: 200, headers: [['content-type', 'application/json']] },
    { kind: 'json', value: body },
  ),
});

export const executeLocalAlphaSearchStage = defineTerminal({
  name: 'gateway:alpha-search:execute-local-search',
  services: service<GatewayServices>(),
  request: {
    payload: required<OpenAIAlphaSearchPayload>(),
  },
  response: {
    response: required<ProtocolOperationResult<'alphaSearch'>>(),
  },
  execute: async (req, scope) => {
    const body = req.payload;
    const parsed = parseOpenAISearchCommands(body.commands ?? {});
    if (parsed.unsupported !== undefined) {
      return jsonOkResponse({ encrypted_output: null, output: parsed.unsupported });
    }
    if (parsed.commands.length === 0) {
      return jsonOkResponse({
        encrypted_output: null,
        output: 'No web search commands were provided. Populate at least one of `search_query`, `open`, or `find`.',
      });
    }

    const session = scope.services.localWebSearch.createSession({ apiKeyId: scope.services.auth.apiKey.id });
    try {
      const result = await session.execute({
        operations: parsed.commands.filter(isOpenAISearchOperation),
        ...openAISearchRequestOptions(body.settings, body.commands?.response_length),
      }, scope.signal);
      return jsonOkResponse({ encrypted_output: null, output: renderAlphaSearchOutput(parsed.commands, result) });
    } catch (error) {
      if (scope.signal.aborted) return { response: abortedError(scope.signal) };
      throw error;
    }
  },
});
