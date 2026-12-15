import { geminiGenerateContentGenerateTargetPicker } from '../../lib/shape.ts';
import type { HostedToolRegistration } from './index.ts';
import {
  buildHostedToolExecutionResult,
  createHostedToolHistoryExpander,
  errorMessage,
  hasServerToolInvocationHistory,
  mergeGroundingMetadata,
  settleHostedToolExecution,
} from './shared.ts';
import {
  extractUrlHostname,
  normalizeDomainEntry,
  truncatePreservingCodePoints,
  type WebSearchBackendResult,
} from '@floway-dev/gateway-web-search';
import { isJsonObject } from '@floway-dev/protocols/common';
import type {
  GeminiGenerateContentCandidate,
  GeminiGenerateContentFunctionDeclaration,
  GeminiGenerateContentGroundingChunk,
  GeminiGenerateContentToolConfig,
  GeminiGenerateContentToolGroup,
} from '@floway-dev/protocols/gemini-generate-content';

const SHIM_TOOL_NAME = 'google_search';
const ITERATION_CAP = 30;
const MAX_SEARCH_SNIPPET_CHARS = 2_048;
const MAX_QUERIES_PER_CALL = 10;
// Vertex AI default limit on `Tool.GoogleSearch.exclude_domains`.
// https://github.com/googleapis/googleapis/blob/bc7e3baa28fbb223fa93782e130260fab8205bfc/google/cloud/aiplatform/v1beta1/tool.proto#L70-L74
const MAX_EXCLUDE_DOMAINS = 2_000;

const GOOGLE_SEARCH_HOSTED_TOOL_KEYS = [
  'googleSearch',
  'googleSearchRetrieval',
] as const satisfies readonly (keyof GeminiGenerateContentToolGroup)[];

const GOOGLE_SEARCH_TOOL_TYPES: readonly string[] = [
  'GOOGLE_SEARCH_WEB',
  'GOOGLE_SEARCH_IMAGE',
];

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
  readonly webSearchQueries: readonly string[];
  readonly imageSearchQueries: readonly string[];
  readonly groundingChunks: readonly GeminiGenerateContentGroundingChunk[];
}

const createGoogleSearchCollector = () => {
  const webSearchQueries: string[] = [];
  const imageSearchQueries: string[] = [];
  const groundingChunks: GeminiGenerateContentGroundingChunk[] = [];
  return {
    record: (metadata: GoogleSearchMetadata): void => {
      webSearchQueries.push(...metadata.webSearchQueries);
      imageSearchQueries.push(...metadata.imageSearchQueries);
      groundingChunks.push(...metadata.groundingChunks);
    },
    applyToCandidate: (candidate: GeminiGenerateContentCandidate): GeminiGenerateContentCandidate => {
      const groundingMetadata = mergeGroundingMetadata(candidate.groundingMetadata, {
        webSearchQueries,
        imageSearchQueries,
        groundingChunks,
      });
      return groundingMetadata === undefined || groundingMetadata === candidate.groundingMetadata
        ? candidate
        : { ...candidate, groundingMetadata };
    },
  };
};

// Matches Vertex AI's tolerant `excludeDomains` handling: only non-string items
// fail validation, while blank/invalid strings are skipped and http(s) URLs reduce to hostnames.
// https://github.com/googleapis/googleapis/blob/bc7e3baa28fbb223fa93782e130260fab8205bfc/google/cloud/aiplatform/v1beta1/tool.proto#L69-L74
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
    const candidate = /^https?:\/\//i.test(trimmed) ? (extractUrlHostname(trimmed) ?? '') : trimmed;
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

// https://ai.google.dev/api/generate-content#Resource:Tool
const validateAndExtractGoogleSearchConfig = (
  tools: readonly GeminiGenerateContentToolGroup[],
  retrievalConfig: GeminiGenerateContentToolConfig['retrievalConfig'],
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
  if (!isJsonObject(args)) {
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

const renderWebQueryResult = (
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
    const domain = extractUrlHostname(item.source);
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

const renderImageQueryResult = (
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
    const domain = item.domain ?? extractUrlHostname(item.sourceUrl ?? item.imageUrl);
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

const expandGoogleSearchHistoryInvocation = createHostedToolHistoryExpander({
  toolTypes: GOOGLE_SEARCH_TOOL_TYPES,
  invalidReplayMessage: 'Invalid Google Search replay data',
  missingHistoryNotice: 'Prior Google Search results were not preserved in conversation history. Call google_search again if you need them.',
});

export const googleSearchHostedTool: HostedToolRegistration = ({ payload, model }) => {
  const targetApi = geminiGenerateContentGenerateTargetPicker.pick(model.endpoints);
  if (targetApi === 'geminiGenerateContent' && model.options.geminiGenerateContentWebSearch !== 'shim') {
    return { type: 'inactive' };
  }

  const tools = payload.tools;
  const hasDeclared = Array.isArray(tools) && tools.some(
    group => group.googleSearch !== undefined || group.googleSearchRetrieval !== undefined,
  );
  if (!hasDeclared) {
    if (!hasServerToolInvocationHistory(payload, GOOGLE_SEARCH_TOOL_TYPES)) {
      return { type: 'inactive' };
    }
    return {
      type: 'active',
      baseToolName: SHIM_TOOL_NAME,
      expandHistoryInvocation: expandGoogleSearchHistoryInvocation,
    };
  }

  const validated = validateAndExtractGoogleSearchConfig(tools, payload.toolConfig?.retrievalConfig);
  if (!validated.ok) {
    return { type: 'invalid-request', message: validated.message };
  }

  const config = validated.config;
  const collector = createGoogleSearchCollector();

  return {
    type: 'active',
    baseToolName: SHIM_TOOL_NAME,
    consumedToolConfigKeys: ['retrievalConfig'] as const,
    expandHistoryInvocation: expandGoogleSearchHistoryInvocation,
    hosted: {
      toolKeys: GOOGLE_SEARCH_HOSTED_TOOL_KEYS,
      buildFunctionDeclaration: toolName => buildGoogleSearchFunctionDeclaration(toolName, config),
      applyToCandidate: collector.applyToCandidate,
      dispatcher: ({ call, loopState, producer }) => {
        const { signal } = producer;
        const slotId = call.id ?? `gs_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;

        if (loopState.iterationCount > ITERATION_CAP) {
          const limitPayload = {
            error: `Web search iteration limit (${ITERATION_CAP}) reached. Summarize what you have already found and answer the user directly.`,
          };
          return {
            id: slotId,
            run: async () => buildHostedToolExecutionResult({
              toolType: 'GOOGLE_SEARCH_WEB',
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
            run: async () => buildHostedToolExecutionResult({
              toolType: 'GOOGLE_SEARCH_WEB',
              toolCallArgs: call.args ?? {},
              response: invalidPayload,
              toolResponse: invalidPayload,
            }),
          };
        }

        const { webQueries, imageQueries } = parsed;
        const toolCallArgs: Record<string, unknown> = {
          ...(webQueries.length > 0 ? { queries: [...webQueries] } : {}),
          ...(imageQueries.length > 0 ? { imageQueries: [...imageQueries] } : {}),
        };
        const sharedRequestOptions = {
          ...(config.blockedDomains !== undefined ? { blockedDomains: [...config.blockedDomains] } : {}),
          ...(config.publishedAfter !== undefined ? { publishedAfter: config.publishedAfter } : {}),
          ...(config.publishedBefore !== undefined ? { publishedBefore: config.publishedBefore } : {}),
          ...(config.language !== undefined ? { language: config.language } : {}),
          ...(config.coordinates !== undefined ? { userLocation: { coordinates: config.coordinates } } : {}),
          signal,
        };
        const recordMetadata = (groundingChunks: readonly GeminiGenerateContentGroundingChunk[] = []) => () => {
          collector.record({
            webSearchQueries: webQueries,
            imageSearchQueries: imageQueries,
            groundingChunks,
          });
        };
        const run = settleHostedToolExecution(
          async () => {
            const configured = await producer.services.localWebSearch.resolveBackend();
            if (configured.type === 'enabled') {
              const apiKeyId = producer.services.auth.apiKey.id;
              const runQueries = (
                queries: readonly string[],
                searchTypes: { readonly web: boolean; readonly images: boolean },
              ) => Promise.all(
                queries.map(async query => ({
                  query,
                  result: await producer.services.localWebSearch.search({
                    backend: configured.impl,
                    backendName: configured.backend,
                    keyId: apiKeyId,
                    request: {
                      query,
                      ...sharedRequestOptions,
                      searchTypes,
                    },
                  }),
                })),
              );

              const [webResults, imageResults] = await Promise.all([
                runQueries(webQueries, { web: true, images: false }),
                runQueries(imageQueries, { web: false, images: true }),
              ]);

              const renderedWeb = webResults.map(({ query, result }) => renderWebQueryResult(query, result));
              const renderedImages = imageResults.map(({ query, result }) => renderImageQueryResult(query, result));
              const groundingChunks = [
                ...renderedWeb.flatMap(entry => entry.chunks),
                ...renderedImages.flatMap(entry => entry.chunks),
              ];
              const responsePayload: Record<string, unknown> = {
                ...(renderedWeb.length > 0 ? { results: renderedWeb.map(entry => entry.entry) } : {}),
                ...(renderedImages.length > 0 ? { imageResults: renderedImages.map(entry => entry.entry) } : {}),
              };
              return buildHostedToolExecutionResult({
                toolType: 'GOOGLE_SEARCH_WEB',
                toolCallArgs,
                response: responsePayload,
                toolResponse: toolCallArgs,
                commitMetadata: recordMetadata(groundingChunks),
              });
            }

            const message = configured.type === 'disabled'
              ? 'Web search is not enabled in Floway search settings.'
              : `Configured web search backend '${configured.backend}' is missing its API credential.`;
            const errorPayload = { error: message };
            return buildHostedToolExecutionResult({
              toolType: 'GOOGLE_SEARCH_WEB',
              toolCallArgs,
              response: errorPayload,
              toolResponse: errorPayload,
              commitMetadata: recordMetadata(),
            });
          },
          error => {
            const errorPayload = { error: `Web search failed: ${errorMessage(error)}` };
            return buildHostedToolExecutionResult({
              toolType: 'GOOGLE_SEARCH_WEB',
              toolCallArgs,
              response: errorPayload,
              toolResponse: errorPayload,
              commitMetadata: recordMetadata(),
            });
          },
          signal,
        );

        return { id: slotId, run };
      },
    },
  };
};
