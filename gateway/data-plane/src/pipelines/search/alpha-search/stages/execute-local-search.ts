import type {
  GatewayCoreOutput,
  GatewayServices,
} from '../../../common/index.ts';
import {
  assertLocalWebSearchSupport,
  isLocalOperation,
  parseWebSearchOperations,
  UnsupportedLocalWebSearchFeatureError,
} from '../../openai/commands.ts';
import { renderAlphaSearchOutput } from '../../openai/render.ts';
import { localSearchSettings, searchOptionsForCall } from '../../openai/settings.ts';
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
    try {
      assertLocalWebSearchSupport(body.commands ?? {});
    } catch (error) {
      if (error instanceof UnsupportedLocalWebSearchFeatureError) {
        return jsonOkResponse({ encrypted_output: null, output: error.message });
      }
      throw error;
    }

    const parsed = parseWebSearchOperations(body.commands ?? {});
    if (parsed.kind !== 'ops' || parsed.ops.length === 0) {
      return jsonOkResponse({
        encrypted_output: null,
        output: 'No web search commands were provided. Populate at least one of `search_query`, `open`, or `find`.',
      });
    }

    const session = scope.services.localWebSearch.createSession({ apiKeyId: scope.services.auth.apiKey.id });
    try {
      const result = await session.execute({
        operations: parsed.ops.filter(isLocalOperation),
        ...searchOptionsForCall(localSearchSettings(body.settings), body.commands?.response_length),
      }, scope.signal);
      return jsonOkResponse({ encrypted_output: null, output: renderAlphaSearchOutput(parsed.ops, result) });
    } catch (error) {
      if (scope.signal.aborted) return { response: abortedError(scope.signal) };
      throw error;
    }
  },
});
