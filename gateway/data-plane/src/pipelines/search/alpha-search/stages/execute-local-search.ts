import type {
  GatewayCoreOutput,
  GatewayServices,
} from '../../../common/index.ts';
import {
  isOpenAISearchOperation,
  parseOpenAISearchCommands,
  type OpenAISearchCommand,
  type OpenAISearchOperation,
} from '../../../common/lib/openai-search/commands.ts';
import {
  formatSearchResultsText,
  renderImageSearchOutcome,
  renderPageOutcomeEntry,
  renderSearchOutcomeEntries,
  requireSearchOutcome,
} from '../../../common/lib/openai-search/render.ts';
import { openAISearchRequestOptions } from '../../../common/lib/openai-search/settings.ts';
import type { SearchResultIR } from '@floway-dev/gateway-web-search';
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

// Alpha accepts heterogeneous batches. Diagnostics keep their position but
// do not advance the cursor into the ordered list of executed operations.
const renderAlphaSearchOutput = (
  commands: readonly OpenAISearchCommand[],
  result: SearchResultIR<OpenAISearchOperation>,
  caption = false,
): string => {
  let index = 0;
  return commands.map(command => {
    switch (command.kind) {
    case 'wrong-type': return command.message;
    case 'invalid': {
      const op = command.attempted;
      if (op.kind === 'find') return command.message;
      return formatSearchResultsText(
        op.kind === 'open' ? op.url : op.query,
        [{ url: '', title: command.title, snippet: command.message }],
      );
    }
    case 'search': return formatSearchResultsText(command.query, renderSearchOutcomeEntries(requireSearchOutcome(result, index++, command.id)));
    case 'image-search': return renderImageSearchOutcome(command.query, requireSearchOutcome(result, index++, command.id), caption).outputText;
    case 'open':
    case 'find': return renderPageOutcomeEntry(command, requireSearchOutcome(result, index++, command.id)).snippet;
    }
  }).join('\n\n');
};

export const renderAlphaSearchOutputForTesting = renderAlphaSearchOutput;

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
        output: 'No web search commands were provided. Populate at least one of `search_query`, `image_query`, `open`, or `find`.',
      });
    }

    const session = scope.services.localWebSearch.createSession({ apiKeyId: scope.services.auth.apiKey.id });
    try {
      const result = await session.execute({
        operations: parsed.commands.filter(isOpenAISearchOperation),
        ...openAISearchRequestOptions(body.settings, body.commands?.response_length),
      }, scope.signal);
      return jsonOkResponse({
        encrypted_output: null,
        output: renderAlphaSearchOutput(parsed.commands, result, body.settings?.image_settings?.caption),
      });
    } catch (error) {
      if (scope.signal.aborted) return { response: abortedError(scope.signal) };
      throw error;
    }
  },
});
