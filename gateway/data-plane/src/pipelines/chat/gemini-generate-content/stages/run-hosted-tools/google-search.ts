import { isEqual } from 'es-toolkit';

import { getCompiledDataPlane } from '../../../../compiled.ts';
import {
  GOOGLE_SEARCH_HOSTED_TOOL_KEYS,
  GOOGLE_SEARCH_TOOL_TYPES,
  googleSearchHostedToolEnabled,
  hasGoogleSearchDeclaration,
  hasServerToolInvocationHistory,
} from '../../lib/hosted-tools.ts';
import { geminiGenerateContentGenerateTargetPicker } from '../../lib/shape.ts';
import type {
  GeminiHostedToolCandidateCollector,
  GeminiHostedToolExecutionReturn,
  GeminiHostedToolHistoryExpansion,
  GeminiHostedToolHistoryInvocation,
  GeminiHostedToolProducerContext,
  GeminiHostedToolRegistration,
} from './index.ts';
import {
  abortedHostedToolReturn,
  errorMessage,
  extractHostname,
  formatSubRequestOperationError,
  mergeGroundingMetadata,
  settleHostedToolExecution,
} from './shared.ts';
import {
  normalizeDomainEntry,
  truncatePreservingCodePoints,
  type WebSearchBackendResult,
} from '@floway-dev/gateway-web-search';
import { isJsonObject } from '@floway-dev/protocols/common';
import type {
  GeminiGenerateContentFunctionDeclaration,
  GeminiGenerateContentGroundingChunk,
  GeminiGenerateContentToolGroup,
} from '@floway-dev/protocols/gemini-generate-content';

const SHIM_TOOL_NAME = 'google_search';
const ITERATION_CAP = 30;
const MAX_SEARCH_SNIPPET_CHARS = 2_048;
const MAX_QUERIES_PER_CALL = 10;
const MAX_EXCLUDE_DOMAINS = 2_000;

interface GoogleSearchConfig {
  readonly blockedDomains?: readonly string[];
  readonly recencyDays?: number;
  readonly timeRangeHint?: string;
  readonly retrievalHint?: string;
}

interface GoogleSearchMetadata {
  readonly webSearchQueries?: readonly string[];
  readonly groundingChunks?: readonly GeminiGenerateContentGroundingChunk[];
}

interface GoogleSearchReplayData {
  readonly toolCallArgs: Record<string, unknown>;
  readonly response: Record<string, unknown>;
}

const isGoogleSearchReplayData = (value: unknown): value is GoogleSearchReplayData =>
  isJsonObject(value)
  && isJsonObject(value.toolCallArgs)
  && isJsonObject(value.response);

const buildGoogleSearchExecutionResult = (args: {
  readonly toolCallArgs: Record<string, unknown>;
  readonly response: Record<string, unknown>;
  readonly toolResponse?: Record<string, unknown>;
  readonly metadata?: GoogleSearchMetadata;
}): GeminiHostedToolExecutionReturn => ({
  response: args.response,
  toolType: 'GOOGLE_SEARCH_WEB',
  toolCallArgs: args.toolCallArgs,
  ...(args.toolResponse !== undefined ? { toolResponse: args.toolResponse } : {}),
  ...(args.metadata !== undefined ? { metadata: args.metadata } : {}),
  replayData: {
    toolCallArgs: args.toolCallArgs,
    response: args.response,
  } satisfies GoogleSearchReplayData,
});

const createGoogleSearchCollector = (): GeminiHostedToolCandidateCollector => {
  const webSearchQueries: string[] = [];
  const groundingChunks: GeminiGenerateContentGroundingChunk[] = [];
  return {
    record: metadata => {
      const typed = metadata as GoogleSearchMetadata;
      if (typed.webSearchQueries !== undefined) webSearchQueries.push(...typed.webSearchQueries);
      if (typed.groundingChunks !== undefined) groundingChunks.push(...typed.groundingChunks);
    },
    applyToCandidate: candidate => {
      const groundingMetadata = mergeGroundingMetadata(candidate.groundingMetadata, {
        webSearchQueries,
        groundingChunks,
      });
      return groundingMetadata === candidate.groundingMetadata
        ? candidate
        : { ...candidate, ...(groundingMetadata !== undefined ? { groundingMetadata } : {}) };
    },
  };
};

// Vertex AI tolerates empty strings and scheme-prefixed URLs in `excludeDomains`,
// normalizing usable hostnames and skipping blank/unparseable entries while still
// rejecting non-string JSON items.
const normalizeExcludeDomains = (
  entries: readonly unknown[],
  toolIndex: number,
): { readonly ok: true; readonly domains: string[] } | { readonly ok: false; readonly message: string } => {
  const domains: string[] = [];
  const seen = new Set<string>();
  for (const [entryIndex, entry] of entries.entries()) {
    if (typeof entry !== 'string') {
      return { ok: false, message: `tools[${toolIndex}].googleSearch.excludeDomains[${entryIndex}] must be a string.` };
    }
    const trimmed = entry.trim();
    const candidate = /^https?:\/\//i.test(trimmed) ? (extractHostname(trimmed) ?? '') : trimmed;
    const normalized = normalizeDomainEntry(candidate);
    if (normalized === null || seen.has(normalized)) continue;
    seen.add(normalized);
    domains.push(normalized);
  }
  return { ok: true, domains };
};

const parseRfc3339Ms = (raw: unknown, fieldPath: string): { readonly ok: true; readonly ms: number; readonly text: string } | { readonly ok: false; readonly message: string } => {
  if (typeof raw !== 'string' || raw.trim() === '') {
    return { ok: false, message: `${fieldPath} must be a non-empty RFC 3339 timestamp string.` };
  }
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) {
    return { ok: false, message: `${fieldPath} is not a valid RFC 3339 timestamp: '${raw}'.` };
  }
  return { ok: true, ms, text: raw };
};

// https://ai.google.dev/api/generate-content#GoogleSearch
const validateAndExtractGoogleSearchConfig = (
  tools: readonly GeminiGenerateContentToolGroup[],
  retrievalConfig: { readonly latLng?: { readonly latitude?: number; readonly longitude?: number }; readonly languageCode?: string } | undefined,
): { readonly ok: true; readonly config: GoogleSearchConfig } | { readonly ok: false; readonly message: string } => {
  let blockedDomains: string[] | undefined;
  let recencyDays: number | undefined;
  let timeRangeHint: string | undefined;

  for (const [toolIndex, group] of tools.entries()) {
    if (group.googleSearch !== undefined) {
      if (!isJsonObject(group.googleSearch)) {
        return { ok: false, message: `tools[${toolIndex}].googleSearch must be an object.` };
      }
      const gs = group.googleSearch as Record<string, unknown>;

      if (gs.timeRangeFilter !== undefined && gs.timeRangeFilter !== null) {
        if (!isJsonObject(gs.timeRangeFilter)) {
          return { ok: false, message: `tools[${toolIndex}].googleSearch.timeRangeFilter must be an object.` };
        }
        const filter = gs.timeRangeFilter;
        const startParsed = filter.startTime !== undefined
          ? parseRfc3339Ms(filter.startTime, `tools[${toolIndex}].googleSearch.timeRangeFilter.startTime`)
          : undefined;
        if (startParsed !== undefined && !startParsed.ok) return startParsed;
        const endParsed = filter.endTime !== undefined
          ? parseRfc3339Ms(filter.endTime, `tools[${toolIndex}].googleSearch.timeRangeFilter.endTime`)
          : undefined;
        if (endParsed !== undefined && !endParsed.ok) return endParsed;
        const invertedRange = startParsed !== undefined && endParsed !== undefined && endParsed.ms < startParsed.ms;
        if (startParsed !== undefined && !invertedRange) {
          const ageMs = Date.now() - startParsed.ms;
          recencyDays = ageMs > 0 ? Math.max(1, Math.ceil(ageMs / 86_400_000)) : 1;
        }
        if ((startParsed !== undefined || endParsed !== undefined) && !invertedRange) {
          timeRangeHint = [
            startParsed ? `from ${startParsed.text}` : undefined,
            endParsed ? `until ${endParsed.text}` : undefined,
          ].filter(Boolean).join(' ');
        }
      }

      if (gs.searchTypes !== undefined && gs.searchTypes !== null) {
        if (!isJsonObject(gs.searchTypes)) {
          return { ok: false, message: `tools[${toolIndex}].googleSearch.searchTypes must be an object.` };
        }
        if (gs.searchTypes.imageSearch !== undefined && gs.searchTypes.webSearch === undefined) {
          return {
            ok: false,
            message: `tools[${toolIndex}].googleSearch.searchTypes.imageSearch is not supported without webSearch.`,
          };
        }
      }

      if (gs.excludeDomains !== undefined && gs.excludeDomains !== null) {
        if (!Array.isArray(gs.excludeDomains)) {
          return { ok: false, message: `tools[${toolIndex}].googleSearch.excludeDomains must be an array of domain strings.` };
        }
        if (gs.excludeDomains.length > MAX_EXCLUDE_DOMAINS) {
          return { ok: false, message: `tools[${toolIndex}].googleSearch.excludeDomains accepts at most ${MAX_EXCLUDE_DOMAINS} entries.` };
        }
        const normalized = normalizeExcludeDomains(gs.excludeDomains, toolIndex);
        if (!normalized.ok) return normalized;
        blockedDomains = normalized.domains;
      }
    }

    if (group.googleSearchRetrieval !== undefined) {
      if (!isJsonObject(group.googleSearchRetrieval)) {
        return { ok: false, message: `tools[${toolIndex}].googleSearchRetrieval must be an object.` };
      }
    }
  }

  let retrievalHint: string | undefined;
  if (retrievalConfig !== undefined) {
    const hints: string[] = [];
    if (typeof retrievalConfig.languageCode === 'string' && retrievalConfig.languageCode.trim().length > 0) {
      hints.push(`language=${retrievalConfig.languageCode.trim()}`);
    }
    if (
      typeof retrievalConfig.latLng?.latitude === 'number'
      && typeof retrievalConfig.latLng?.longitude === 'number'
    ) {
      hints.push(`location=(${retrievalConfig.latLng.latitude}, ${retrievalConfig.latLng.longitude})`);
    }
    if (hints.length > 0) retrievalHint = hints.join(', ');
  }

  return {
    ok: true,
    config: {
      ...(blockedDomains !== undefined && blockedDomains.length > 0 ? { blockedDomains } : {}),
      ...(recencyDays !== undefined ? { recencyDays } : {}),
      ...(timeRangeHint !== undefined ? { timeRangeHint } : {}),
      ...(retrievalHint !== undefined ? { retrievalHint } : {}),
    },
  };
};

const buildGoogleSearchFunctionDeclaration = (
  toolName: string,
  config: GoogleSearchConfig,
): GeminiGenerateContentFunctionDeclaration => {
  const hints: string[] = [];
  if (config.timeRangeHint !== undefined) hints.push(`Focus on results ${config.timeRangeHint}.`);
  if (config.retrievalHint !== undefined) hints.push(`Default search context: ${config.retrievalHint}.`);
  const description = [
    'Search the web via Google Search to retrieve current, verifiable information and source URLs.',
    'You may submit multiple concise queries in parallel in one call.',
    ...hints,
  ].join(' ');

  return {
    name: toolName,
    description,
    parameters: {
      type: 'OBJECT',
      properties: {
        queries: {
          type: 'ARRAY',
          description: 'One or more concise web search queries to run.',
          items: { type: 'STRING' },
        },
      },
      required: ['queries'],
    },
  };
};

const extractSearchQueries = (args: Record<string, unknown> | undefined): { readonly ok: true; readonly queries: string[] } | { readonly ok: false; readonly message: string } => {
  if (args === undefined || !isJsonObject(args)) {
    return { ok: false, message: 'Arguments must be a JSON object with a non-empty `queries` string array.' };
  }
  const rawList = Array.isArray(args.queries)
    ? args.queries
    : typeof args.query === 'string'
      ? [args.query]
      : null;
  if (rawList === null) {
    return { ok: false, message: 'Missing required `queries` string array.' };
  }
  const queries: string[] = [];
  const seen = new Set<string>();
  for (const entry of rawList) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    queries.push(trimmed);
    if (queries.length >= MAX_QUERIES_PER_CALL) break;
  }
  if (queries.length === 0) {
    return { ok: false, message: '`queries` must contain at least one non-empty search query string.' };
  }
  return { ok: true, queries };
};

const MARKDOWN_LINK_RE = /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g;

const extractMarkdownLinksToChunks = (text: string): GeminiGenerateContentGroundingChunk[] => {
  const chunks: GeminiGenerateContentGroundingChunk[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(MARKDOWN_LINK_RE)) {
    const title = match[1]?.trim();
    const uri = match[2]?.trim();
    if (!uri || seen.has(uri)) continue;
    seen.add(uri);
    const domain = extractHostname(uri);
    chunks.push({ web: { uri, ...(title ? { title } : {}), ...(domain !== undefined ? { domain } : {}) } });
  }
  return chunks;
};

const executeAlphaSearchFallback = async (args: {
  readonly producerCtx: GeminiHostedToolProducerContext;
  readonly sessionId: string;
  readonly queries: readonly string[];
}): Promise<GeminiHostedToolExecutionReturn> => {
  const { producerCtx, sessionId, queries } = args;
  const { signal } = producerCtx.producer;
  if (signal.aborted) return abortedHostedToolReturn(signal);

  const res = await producerCtx.runSubRequest(getCompiledDataPlane().subRequests.alphaSearch, {
    'inbound.http.headers': [],
    payload: {
      id: sessionId,
      input: [],
      commands: {
        search_query: queries.map(q => ({ q })),
      },
      settings: {},
    },
  });

  if (!res.response.ok) {
    const error = res.response.error;
    if (error.kind === 'aborted') {
      return { aborted: true, ...(error.reason === undefined ? {} : { reason: error.reason }) };
    }
    if (signal.aborted) return abortedHostedToolReturn(signal);
    const payload = { error: `Web search failed: ${formatSubRequestOperationError(error)}` };
    return buildGoogleSearchExecutionResult({
      toolCallArgs: { queries: [...queries] },
      response: payload,
      toolResponse: payload,
      metadata: { webSearchQueries: queries },
    });
  }

  if (signal.aborted) return abortedHostedToolReturn(signal);
  const body = res.response.value.body;
  if (body.kind !== 'json' || !isJsonObject(body.value) || typeof body.value.output !== 'string') {
    const payload = { error: 'Search backend returned an unexpected response shape.' };
    return buildGoogleSearchExecutionResult({
      toolCallArgs: { queries: [...queries] },
      response: payload,
      toolResponse: payload,
      metadata: { webSearchQueries: queries },
    });
  }

  const output = body.value.output;
  const groundingChunks = extractMarkdownLinksToChunks(output);
  return buildGoogleSearchExecutionResult({
    toolCallArgs: { queries: [...queries] },
    response: { output },
    toolResponse: { queries: [...queries] },
    metadata: {
      webSearchQueries: queries,
      ...(groundingChunks.length > 0 ? { groundingChunks } : {}),
    },
  });
};

const renderLocalQueryResult = (
  query: string,
  result: WebSearchBackendResult,
): {
  readonly entry: Record<string, unknown>;
  readonly chunks: GeminiGenerateContentGroundingChunk[];
} => {
  if (result.type === 'error') {
    return {
      entry: {
        query,
        error: result.message ?? `Web search failed (${result.errorCode}).`,
      },
      chunks: [],
    };
  }
  const chunks: GeminiGenerateContentGroundingChunk[] = [];
  const sources = result.results.map(item => {
    const domain = extractHostname(item.source);
    chunks.push({
      web: {
        uri: item.source,
        ...(item.title ? { title: item.title } : {}),
        ...(domain !== undefined ? { domain } : {}),
      },
    });
    const snippet = truncatePreservingCodePoints(
      item.content.map(block => block.text).join('\n').trim(),
      MAX_SEARCH_SNIPPET_CHARS,
    );
    return {
      title: item.title,
      url: item.source,
      ...(item.pageAge !== undefined ? { page_age: item.pageAge } : {}),
      snippet,
    };
  });
  return {
    entry: { query, sources },
    chunks,
  };
};

const expandGoogleSearchHistoryInvocation = (
  invocation: GeminiHostedToolHistoryInvocation,
  replay?: { readonly data: unknown },
): GeminiHostedToolHistoryExpansion | undefined => {
  if (!GOOGLE_SEARCH_TOOL_TYPES.includes(invocation.toolType as (typeof GOOGLE_SEARCH_TOOL_TYPES)[number])) {
    return undefined;
  }
  if (replay !== undefined) {
    if (!isGoogleSearchReplayData(replay.data)) {
      throw new TypeError('Invalid Google Search replay data');
    }
    if (invocation.args === undefined || isEqual(replay.data.toolCallArgs, invocation.args)) {
      return {
        callSource: 'replay',
        response: replay.data.response,
      };
    }
  }
  return {
    callSource: 'synthesized',
    synthesizedCall: {
      ...(invocation.id === undefined ? {} : { id: invocation.id }),
      args: invocation.args ?? {},
    },
    response: invocation.response ?? {
      notice: 'Prior Google Search results were not preserved in conversation history. Call google_search again if you need them.',
    },
  };
};

export const googleSearchHostedTool: GeminiHostedToolRegistration = async ({ payload, model, scope }) => {
  const targetApi = geminiGenerateContentGenerateTargetPicker.pick(model.endpoints);
  if (!googleSearchHostedToolEnabled(targetApi, model.options)) {
    return { type: 'inactive' };
  }

  const hasDeclared = hasGoogleSearchDeclaration(payload);
  const hasReplay = hasServerToolInvocationHistory(payload, GOOGLE_SEARCH_TOOL_TYPES);
  if (!hasDeclared && !hasReplay) return { type: 'inactive' };

  const validated = validateAndExtractGoogleSearchConfig(
    payload.tools ?? [],
    payload.toolConfig?.retrievalConfig,
  );
  if (!validated.ok) {
    return { type: 'invalid-request', message: validated.message };
  }

  const config = validated.config;
  const webSearchConfig = await scope.services.localWebSearch.loadConfig();
  const passthroughAlpha = webSearchConfig.passthroughOpenAiSearch.enabled;
  const apiKeyId = scope.services.auth.apiKey.id;
  const sessionId = crypto.randomUUID();

  return {
    type: 'active',
    baseToolName: SHIM_TOOL_NAME,
    ...(hasDeclared ? { consumedToolConfigKeys: ['retrievalConfig'] as const } : {}),
    expandHistoryInvocation: expandGoogleSearchHistoryInvocation,
    ...(hasDeclared
      ? {
          hosted: {
            toolKeys: GOOGLE_SEARCH_HOSTED_TOOL_KEYS,
            toolTypes: GOOGLE_SEARCH_TOOL_TYPES,
            buildFunctionDeclaration: toolName => buildGoogleSearchFunctionDeclaration(toolName, config),
            createCollector: createGoogleSearchCollector,
            dispatcher: ({ call, loopState, producerCtx }) => {
              const { signal } = producerCtx.producer;
              const slotId = call.id ?? `gs_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;

              if (loopState.iterationCount > ITERATION_CAP) {
                const limitPayload = {
                  error: `Web search iteration limit (${ITERATION_CAP}) reached. Summarize what you have already found and answer the user directly.`,
                };
                return {
                  id: slotId,
                  run: async () => buildGoogleSearchExecutionResult({
                    toolCallArgs: call.args ?? {},
                    response: limitPayload,
                    toolResponse: limitPayload,
                  }),
                };
              }

              const parsed = extractSearchQueries(call.args);
              if (!parsed.ok) {
                const invalidPayload = { error: parsed.message };
                return {
                  id: slotId,
                  run: async () => buildGoogleSearchExecutionResult({
                    toolCallArgs: call.args ?? {},
                    response: invalidPayload,
                    toolResponse: invalidPayload,
                  }),
                };
              }

              const { queries } = parsed;
              const run = settleHostedToolExecution(
                async () => {
                  const configured = await producerCtx.producer.services.localWebSearch.resolveBackend();
                  if (configured.type === 'enabled') {
                    const results = await Promise.all(
                      queries.map(async query => ({
                        query,
                        result: await producerCtx.producer.services.localWebSearch.search({
                          backend: configured.impl,
                          backendName: configured.backend,
                          keyId: apiKeyId,
                          request: {
                            query,
                            ...(config.blockedDomains !== undefined ? { blockedDomains: [...config.blockedDomains] } : {}),
                            ...(config.recencyDays !== undefined ? { recencyDays: config.recencyDays } : {}),
                            signal,
                          },
                        }),
                      })),
                    );
                    if (signal.aborted) return abortedHostedToolReturn(signal);

                    const rendered = results.map(({ query, result }) => renderLocalQueryResult(query, result));
                    const groundingChunks = rendered.flatMap(entry => entry.chunks);
                    return buildGoogleSearchExecutionResult({
                      toolCallArgs: { queries },
                      response: { results: rendered.map(entry => entry.entry) },
                      toolResponse: { queries },
                      metadata: {
                        webSearchQueries: queries,
                        ...(groundingChunks.length > 0 ? { groundingChunks } : {}),
                      },
                    });
                  }

                  if (passthroughAlpha) {
                    return await executeAlphaSearchFallback({ producerCtx, sessionId, queries });
                  }

                  const message = configured.type === 'disabled'
                    ? 'Web search is not enabled in Floway search settings.'
                    : `Configured web search backend '${configured.backend}' is missing its API credential.`;
                  const errorPayload = { error: message };
                  return buildGoogleSearchExecutionResult({
                    toolCallArgs: { queries },
                    response: errorPayload,
                    toolResponse: errorPayload,
                    metadata: { webSearchQueries: queries },
                  });
                },
                error => {
                  const errorPayload = { error: `Web search failed: ${errorMessage(error)}` };
                  return buildGoogleSearchExecutionResult({
                    toolCallArgs: { queries: [...queries] },
                    response: errorPayload,
                    toolResponse: errorPayload,
                    ...(queries.length > 0 ? { metadata: { webSearchQueries: queries } } : {}),
                  });
                },
                signal,
              );

              return { id: slotId, run };
            },
          },
        }
      : {}),
  };
};
