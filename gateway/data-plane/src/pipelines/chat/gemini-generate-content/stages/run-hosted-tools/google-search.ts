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
  readonly publishedAfter?: string;
  readonly publishedBefore?: string;
  readonly language?: string;
  readonly coordinates?: { readonly latitude: number; readonly longitude: number };
  readonly webSearch: boolean;
  readonly imageSearch: boolean;
}

interface GoogleSearchMetadata {
  readonly webSearchQueries?: readonly string[];
  readonly imageSearchQueries?: readonly string[];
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
  const imageSearchQueries: string[] = [];
  const groundingChunks: GeminiGenerateContentGroundingChunk[] = [];
  return {
    record: metadata => {
      const typed = metadata as GoogleSearchMetadata;
      if (typed.webSearchQueries !== undefined) webSearchQueries.push(...typed.webSearchQueries);
      if (typed.imageSearchQueries !== undefined) imageSearchQueries.push(...typed.imageSearchQueries);
      if (typed.groundingChunks !== undefined) groundingChunks.push(...typed.groundingChunks);
    },
    applyToCandidate: candidate => {
      const groundingMetadata = mergeGroundingMetadata(candidate.groundingMetadata, {
        webSearchQueries,
        imageSearchQueries,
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
  let publishedAfter: string | undefined;
  let publishedBefore: string | undefined;
  let webSearch = true;
  let imageSearch = false;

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
        if (!invertedRange) {
          if (startParsed !== undefined) publishedAfter = startParsed.text;
          if (endParsed !== undefined) publishedBefore = endParsed.text;
        }
      }

      if (gs.searchTypes !== undefined && gs.searchTypes !== null) {
        if (!isJsonObject(gs.searchTypes)) {
          return { ok: false, message: `tools[${toolIndex}].googleSearch.searchTypes must be an object.` };
        }
        const hasWeb = gs.searchTypes.webSearch !== undefined;
        const hasImage = gs.searchTypes.imageSearch !== undefined;
        if (hasWeb || hasImage) {
          webSearch = hasWeb;
          imageSearch = hasImage;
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

  const language = typeof retrievalConfig?.languageCode === 'string' && retrievalConfig.languageCode.trim().length > 0
    ? retrievalConfig.languageCode.trim()
    : undefined;
  const coordinates = typeof retrievalConfig?.latLng?.latitude === 'number'
    && typeof retrievalConfig?.latLng?.longitude === 'number'
    && Number.isFinite(retrievalConfig.latLng.latitude)
    && Number.isFinite(retrievalConfig.latLng.longitude)
    ? { latitude: retrievalConfig.latLng.latitude, longitude: retrievalConfig.latLng.longitude }
    : undefined;

  return {
    ok: true,
    config: {
      ...(blockedDomains !== undefined && blockedDomains.length > 0 ? { blockedDomains } : {}),
      ...(publishedAfter !== undefined ? { publishedAfter } : {}),
      ...(publishedBefore !== undefined ? { publishedBefore } : {}),
      ...(language !== undefined ? { language } : {}),
      ...(coordinates !== undefined ? { coordinates } : {}),
      webSearch,
      imageSearch,
    },
  };
};

const buildGoogleSearchFunctionDeclaration = (
  toolName: string,
  config: GoogleSearchConfig,
): GeminiGenerateContentFunctionDeclaration => {
  if (!config.webSearch && config.imageSearch) {
    return {
      name: toolName,
      description: 'Search for images via Google Image Search to retrieve relevant image URLs and source pages. You may submit multiple concise image queries in parallel in one call.',
      parameters: {
        type: 'OBJECT',
        properties: {
          image_queries: {
            type: 'ARRAY',
            description: 'One or more concise image search queries to run.',
            items: { type: 'STRING' },
          },
        },
        required: ['image_queries'],
      },
    };
  }

  if (config.webSearch && config.imageSearch) {
    return {
      name: toolName,
      description: 'Search the web and images via Google Search to retrieve current, verifiable information, source URLs, and relevant images. Populate `queries` for web search and/or `image_queries` for image search.',
      parameters: {
        type: 'OBJECT',
        properties: {
          queries: {
            type: 'ARRAY',
            description: 'One or more concise web search queries to run.',
            items: { type: 'STRING' },
          },
          image_queries: {
            type: 'ARRAY',
            description: 'One or more concise image search queries to run.',
            items: { type: 'STRING' },
          },
        },
      },
    };
  }

  return {
    name: toolName,
    description: 'Search the web via Google Search to retrieve current, verifiable information and source URLs. You may submit multiple concise queries in parallel in one call.',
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

const normalizeQueryList = (raw: unknown): string[] => {
  const rawList = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? [raw]
      : [];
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
  return queries;
};

const extractSearchQueries = (
  args: Record<string, unknown> | undefined,
  config: GoogleSearchConfig,
):
  | { readonly ok: true; readonly webQueries: string[]; readonly imageQueries: string[] }
  | { readonly ok: false; readonly message: string } => {
  if (args === undefined || !isJsonObject(args)) {
    return { ok: false, message: 'Arguments must be a JSON object with a non-empty query array.' };
  }
  const rawWeb = normalizeQueryList(args.queries ?? args.query);
  const rawImages = normalizeQueryList(args.image_queries ?? args.image_query);

  const webQueries = config.webSearch ? rawWeb : [];
  const imageQueries = config.imageSearch
    ? (rawImages.length > 0 ? rawImages : (!config.webSearch ? rawWeb : []))
    : [];

  if (webQueries.length === 0 && imageQueries.length === 0) {
    if (!config.webSearch && config.imageSearch) {
      return { ok: false, message: '`image_queries` must contain at least one non-empty image search query string.' };
    }
    if (config.webSearch && config.imageSearch) {
      return { ok: false, message: 'Provide at least one non-empty query in `queries` or `image_queries`.' };
    }
    return { ok: false, message: '`queries` must contain at least one non-empty search query string.' };
  }
  return { ok: true, webQueries, imageQueries };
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

const buildToolCallArgs = (
  webQueries: readonly string[],
  imageQueries: readonly string[],
): Record<string, unknown> => ({
  ...(webQueries.length > 0 ? { queries: [...webQueries] } : {}),
  ...(imageQueries.length > 0 ? { imageQueries: [...imageQueries] } : {}),
});

const buildQueryMetadata = (
  webQueries: readonly string[],
  imageQueries: readonly string[],
  groundingChunks?: readonly GeminiGenerateContentGroundingChunk[],
): GoogleSearchMetadata => ({
  ...(webQueries.length > 0 ? { webSearchQueries: webQueries } : {}),
  ...(imageQueries.length > 0 ? { imageSearchQueries: imageQueries } : {}),
  ...(groundingChunks !== undefined && groundingChunks.length > 0 ? { groundingChunks } : {}),
});

const executeAlphaSearchFallback = async (args: {
  readonly producerCtx: GeminiHostedToolProducerContext;
  readonly sessionId: string;
  readonly webQueries: readonly string[];
  readonly imageQueries: readonly string[];
}): Promise<GeminiHostedToolExecutionReturn> => {
  const { producerCtx, sessionId, webQueries, imageQueries } = args;
  const { signal } = producerCtx.producer;
  if (signal.aborted) return abortedHostedToolReturn(signal);

  const toolCallArgs = buildToolCallArgs(webQueries, imageQueries);
  const res = await producerCtx.runSubRequest(getCompiledDataPlane().subRequests.alphaSearch, {
    'inbound.http.headers': [],
    payload: {
      id: sessionId,
      input: [],
      commands: {
        ...(webQueries.length > 0 ? { search_query: webQueries.map(q => ({ q })) } : {}),
        ...(imageQueries.length > 0 ? { image_query: imageQueries.map(q => ({ q })) } : {}),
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
      toolCallArgs,
      response: payload,
      toolResponse: payload,
      metadata: buildQueryMetadata(webQueries, imageQueries),
    });
  }

  if (signal.aborted) return abortedHostedToolReturn(signal);
  const body = res.response.value.body;
  if (body.kind !== 'json' || !isJsonObject(body.value) || typeof body.value.output !== 'string') {
    const payload = { error: 'Search backend returned an unexpected response shape.' };
    return buildGoogleSearchExecutionResult({
      toolCallArgs,
      response: payload,
      toolResponse: payload,
      metadata: buildQueryMetadata(webQueries, imageQueries),
    });
  }

  const output = body.value.output;
  const groundingChunks = extractMarkdownLinksToChunks(output);
  return buildGoogleSearchExecutionResult({
    toolCallArgs,
    response: { output },
    toolResponse: toolCallArgs,
    metadata: buildQueryMetadata(webQueries, imageQueries, groundingChunks),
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

const renderLocalImageQueryResult = (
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
        error: result.message ?? `Image search failed (${result.errorCode}).`,
      },
      chunks: [],
    };
  }
  const chunks: GeminiGenerateContentGroundingChunk[] = [];
  const images = (result.images ?? []).map(item => {
    const domain = item.domain ?? extractHostname(item.sourceUrl ?? item.imageUrl);
    chunks.push({
      image: {
        imageUri: item.imageUrl,
        ...(item.sourceUrl !== undefined ? { sourceUri: item.sourceUrl } : {}),
        ...(domain !== undefined ? { domain } : {}),
        ...(item.title !== undefined ? { title: item.title } : {}),
      },
    });
    return {
      image_url: item.imageUrl,
      ...(item.sourceUrl !== undefined ? { source_url: item.sourceUrl } : {}),
      ...(item.title !== undefined ? { title: item.title } : {}),
      ...(item.description !== undefined ? { description: item.description } : {}),
    };
  });
  return {
    entry: { query, images },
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

              const parsed = extractSearchQueries(call.args, config);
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

              const { webQueries, imageQueries } = parsed;
              const toolCallArgs = buildToolCallArgs(webQueries, imageQueries);
              const sharedRequestOptions = {
                ...(config.blockedDomains !== undefined ? { blockedDomains: [...config.blockedDomains] } : {}),
                ...(config.publishedAfter !== undefined ? { publishedAfter: config.publishedAfter } : {}),
                ...(config.publishedBefore !== undefined ? { publishedBefore: config.publishedBefore } : {}),
                ...(config.language !== undefined ? { language: config.language } : {}),
                ...(config.coordinates !== undefined ? { userLocation: { coordinates: config.coordinates } } : {}),
                signal,
              };
              const run = settleHostedToolExecution(
                async () => {
                  const configured = await producerCtx.producer.services.localWebSearch.resolveBackend();
                  if (configured.type === 'enabled') {
                    const [webResults, imageResults] = await Promise.all([
                      Promise.all(
                        webQueries.map(async query => ({
                          query,
                          result: await producerCtx.producer.services.localWebSearch.search({
                            backend: configured.impl,
                            backendName: configured.backend,
                            keyId: apiKeyId,
                            request: {
                              query,
                              ...sharedRequestOptions,
                              searchTypes: { web: true, images: false },
                            },
                          }),
                        })),
                      ),
                      Promise.all(
                        imageQueries.map(async query => ({
                          query,
                          result: await producerCtx.producer.services.localWebSearch.search({
                            backend: configured.impl,
                            backendName: configured.backend,
                            keyId: apiKeyId,
                            request: {
                              query,
                              ...sharedRequestOptions,
                              searchTypes: { web: false, images: true },
                            },
                          }),
                        })),
                      ),
                    ]);
                    if (signal.aborted) return abortedHostedToolReturn(signal);

                    const renderedWeb = webResults.map(({ query, result }) => renderLocalQueryResult(query, result));
                    const renderedImages = imageResults.map(({ query, result }) => renderLocalImageQueryResult(query, result));
                    const groundingChunks = [
                      ...renderedWeb.flatMap(entry => entry.chunks),
                      ...renderedImages.flatMap(entry => entry.chunks),
                    ];
                    const responsePayload: Record<string, unknown> = {
                      ...(renderedWeb.length > 0 ? { results: renderedWeb.map(entry => entry.entry) } : {}),
                      ...(renderedImages.length > 0 ? { imageResults: renderedImages.map(entry => entry.entry) } : {}),
                    };
                    return buildGoogleSearchExecutionResult({
                      toolCallArgs,
                      response: responsePayload,
                      toolResponse: toolCallArgs,
                      metadata: buildQueryMetadata(webQueries, imageQueries, groundingChunks),
                    });
                  }

                  if (passthroughAlpha) {
                    return await executeAlphaSearchFallback({ producerCtx, sessionId, webQueries, imageQueries });
                  }

                  const message = configured.type === 'disabled'
                    ? 'Web search is not enabled in Floway search settings.'
                    : `Configured web search backend '${configured.backend}' is missing its API credential.`;
                  const errorPayload = { error: message };
                  return buildGoogleSearchExecutionResult({
                    toolCallArgs,
                    response: errorPayload,
                    toolResponse: errorPayload,
                    metadata: buildQueryMetadata(webQueries, imageQueries),
                  });
                },
                error => {
                  const errorPayload = { error: `Web search failed: ${errorMessage(error)}` };
                  return buildGoogleSearchExecutionResult({
                    toolCallArgs,
                    response: errorPayload,
                    toolResponse: errorPayload,
                    metadata: buildQueryMetadata(webQueries, imageQueries),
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
