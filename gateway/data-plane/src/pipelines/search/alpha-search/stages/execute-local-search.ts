import { quotaExceededResponse } from '../../../../shared/quota-response.ts';
import type {
  GatewayCoreOutput,
  GatewayServices,
} from '../../../common/index.ts';
import { hasQuotaCapacity } from '@floway-dev/gateway-catalog';
import {
  assertLocalWebSearchSupport,
  executeOperationToText,
  isSearchResponseLength,
  maxResultsForContextSize,
  parseWebSearchOperations,
  startBatchFetch,
  UnsupportedLocalWebSearchFeatureError,
  type WebSearchFilters,
} from '@floway-dev/gateway-web-search';
import {
  defineTerminal,
  required,
  service,
} from '@floway-dev/pipeline';
import type { OpenAIAlphaSearchPayload } from '@floway-dev/protocols/openai-alpha-search';
import {
  operationOk,
  type ProtocolOperationResult,
} from '@floway-dev/upstream';

const filtersFromSettings = (settings: OpenAIAlphaSearchPayload['settings']): WebSearchFilters => {
  const filters: WebSearchFilters = {
    maxResults: maxResultsForContextSize(settings?.search_context_size),
  };
  if (settings?.filters?.allowed_domains) filters.allowedDomains = settings.filters.allowed_domains;
  if (settings?.filters?.blocked_domains) filters.blockedDomains = settings.filters.blocked_domains;
  const loc = settings?.user_location;
  if (
    loc
    && (loc.city !== undefined || loc.region !== undefined || loc.country !== undefined || loc.timezone !== undefined)
  ) {
    filters.userLocation = {
      ...(loc.city !== undefined ? { city: loc.city } : {}),
      ...(loc.region !== undefined ? { region: loc.region } : {}),
      ...(loc.country !== undefined ? { country: loc.country } : {}),
      ...(loc.timezone !== undefined ? { timezone: loc.timezone } : {}),
    };
  }
  return filters;
};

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
    if (!await hasQuotaCapacity(scope.services.gatewayRepo, scope.services.auth.user.id, null)) {
      scope.services.dump?.error('gateway');
      return { response: quotaExceededResponse() };
    }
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

    const responseLength = body.commands?.response_length;
    const session = scope.services.localWebSearch.createSession({
      ...(isSearchResponseLength(responseLength) ? { responseLength } : {}),
      filters: filtersFromSettings(body.settings),
      apiKeyId: scope.services.auth.apiKey.id,
      includeSearchActionSources: false,
      signal: scope.signal,
    });

    const batch = await startBatchFetch(parsed, session);
    const blocks = await Promise.all(parsed.ops.map(op => executeOperationToText(op, session, batch)));
    return jsonOkResponse({ encrypted_output: null, output: blocks.join('\n\n') });
  },
});
