import {
  createExternalImageFetcher,
  type ExternalImageFetcher,
} from '../../../common/index.ts';
import { geminiGenerateContentGenerateTargetPicker } from '../../lib/shape.ts';
import type { HostedToolRegistration } from './index.ts';
import {
  buildHostedToolExecutionResult,
  createHostedToolHistoryExpander,
  formatSearchResults,
  hasServerToolInvocationHistory,
  mergeGroundingMetadata,
  settleHostedToolExecution,
  type PerQueryResultEntry,
} from './shared.ts';
import {
  extractUrlHostname,
  normalizeDomainEntry,
  truncatePreservingCodePoints,
  type WebSearchBackendResult,
  type WebSearchImageResult,
} from '@floway-dev/gateway-web-search';
import { dimensionsFromBytes, fitWithin, type ImageProcessor } from '@floway-dev/platform';
import { encodeBase64, isJsonObject, readFiniteJsonNumber } from '@floway-dev/protocols/common';
import type {
  GeminiGenerateContentCandidate,
  GeminiGenerateContentFunctionDeclaration,
  GeminiGenerateContentFunctionResponsePart,
  GeminiGenerateContentGroundingChunk,
  GeminiGenerateContentToolConfig,
  GeminiGenerateContentToolGroup,
} from '@floway-dev/protocols/gemini-generate-content';

// Cross-protocol safe spellings for Gemini's native `google:search` and `google:image_search`
// built-in tools (OpenAI and Anthropic reject `:` in bare function names).
const WEB_SHIM_TOOL_NAME = 'google_search';
const IMAGE_SHIM_TOOL_NAME = 'google_image_search';
const ITERATION_CAP = 30;
const MAX_SEARCH_SNIPPET_CHARS = 2_048;
const MAX_QUERIES_PER_CALL = 10;
// Vertex AI default limit on `Tool.GoogleSearch.exclude_domains`.
// https://github.com/googleapis/googleapis/blob/bc7e3baa28fbb223fa93782e130260fab8205bfc/google/cloud/aiplatform/v1beta1/tool.proto#L70-L74
const MAX_EXCLUDE_DOMAINS = 2_000;

// Vertex AI `google:image_search` injects 2-4 compact thumbnails (~11 KB each)
// into model context and `toolResponse.thoughtSignature`. Fetch up to 8 candidates
// concurrently and keep the first 4 valid compressed WebP thumbnails so a hotlink-
// blocked or non-image URL does not starve the batch.
const MAX_IMAGES_PER_CALL = 4;
const MAX_IMAGE_CANDIDATES_TO_FETCH = 8;
const IMAGE_FETCH_MAX_BYTES = 10 * 1024 * 1024;
const IMAGE_FETCH_TIMEOUT_MS = 10_000;
const IMAGE_THUMBNAIL_MAX_LONG_EDGE = 768;
const SUPPORTED_IMAGE_MEDIA_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);

const GOOGLE_SEARCH_HOSTED_TOOL_KEYS = [
  'googleSearch',
  'googleSearchRetrieval',
] as const satisfies readonly (keyof GeminiGenerateContentToolGroup)[];

const GOOGLE_IMAGE_SEARCH_HOSTED_TOOL_KEYS = [
  'googleSearch',
] as const satisfies readonly (keyof GeminiGenerateContentToolGroup)[];

const GOOGLE_SEARCH_WEB_TOOL_TYPES: readonly string[] = ['GOOGLE_SEARCH_WEB'];
const GOOGLE_SEARCH_IMAGE_TOOL_TYPES: readonly string[] = ['GOOGLE_SEARCH_IMAGE'];

interface GoogleSearchConfig {
  readonly blockedDomains?: readonly string[];
  readonly publishedAfter?: string;
  readonly publishedBefore?: string;
  readonly language?: string;
  readonly coordinates?: { readonly latitude: number; readonly longitude: number };
  readonly webSearch: boolean;
  readonly imageSearch: boolean;
}

interface SearchMetadataBatch {
  readonly webSearchQueries?: readonly string[];
  readonly imageSearchQueries?: readonly string[];
  readonly groundingChunks: readonly GeminiGenerateContentGroundingChunk[];
}

const createSearchMetadataCollector = () => {
  const webSearchQueries: string[] = [];
  const imageSearchQueries: string[] = [];
  const groundingChunks: GeminiGenerateContentGroundingChunk[] = [];
  return {
    record: (metadata: SearchMetadataBatch): void => {
      if (metadata.webSearchQueries !== undefined) webSearchQueries.push(...metadata.webSearchQueries);
      if (metadata.imageSearchQueries !== undefined) imageSearchQueries.push(...metadata.imageSearchQueries);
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
        let startMs: number | undefined;
        let endMs: number | undefined;
        if (gs.timeRangeFilter.startTime !== undefined) {
          const parsed = parseRfc3339Ms(gs.timeRangeFilter.startTime, `tools[${toolIndex}].googleSearch.timeRangeFilter.startTime`);
          if (!parsed.ok) return parsed;
          startMs = parsed.ms;
          publishedAfter = parsed.text;
        }
        if (gs.timeRangeFilter.endTime !== undefined) {
          const parsed = parseRfc3339Ms(gs.timeRangeFilter.endTime, `tools[${toolIndex}].googleSearch.timeRangeFilter.endTime`);
          if (!parsed.ok) return parsed;
          endMs = parsed.ms;
          publishedBefore = parsed.text;
        }
        if (startMs !== undefined && endMs !== undefined && startMs > endMs) {
          publishedAfter = undefined;
          publishedBefore = undefined;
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
      webSearch = true;
    }
  }

  const language = typeof retrievalConfig?.languageCode === 'string' && retrievalConfig.languageCode.trim().length > 0
    ? retrievalConfig.languageCode.trim()
    : undefined;
  const latitude = readFiniteJsonNumber(retrievalConfig?.latLng?.latitude);
  const longitude = readFiniteJsonNumber(retrievalConfig?.latLng?.longitude);
  const coordinates = latitude !== undefined && longitude !== undefined
    ? { latitude, longitude }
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

const sharedSearchOptionsFromConfig = (config: GoogleSearchConfig, signal: AbortSignal) => ({
  ...(config.blockedDomains !== undefined ? { blockedDomains: [...config.blockedDomains] } : {}),
  ...(config.publishedAfter !== undefined ? { publishedAfter: config.publishedAfter } : {}),
  ...(config.publishedBefore !== undefined ? { publishedBefore: config.publishedBefore } : {}),
  ...(config.language !== undefined ? { language: config.language } : {}),
  ...(config.coordinates !== undefined ? { userLocation: { coordinates: config.coordinates } } : {}),
  signal,
});

const buildWebSearchFunctionDeclaration = (toolName: string): GeminiGenerateContentFunctionDeclaration => ({
  name: toolName,
  description: 'Search the web for relevant information when up-to-date knowledge or factual verification is needed. The results will include relevant snippets from web pages.',
  parameters: {
    type: 'OBJECT',
    properties: {
      queries: {
        type: 'ARRAY',
        description: 'The list of queries to issue searches with.',
        items: { type: 'STRING' },
      },
    },
    required: ['queries'],
  },
});

const buildImageSearchFunctionDeclaration = (toolName: string): GeminiGenerateContentFunctionDeclaration => ({
  name: toolName,
  description: 'Search for images on the web to retrieve relevant photographs and visual references.',
  parameters: {
    type: 'OBJECT',
    properties: {
      queries: {
        type: 'ARRAY',
        description: 'The list of image search queries to run.',
        items: { type: 'STRING' },
      },
    },
    required: ['queries'],
  },
});

const extractQueries = (
  args: Record<string, unknown> | undefined,
): { readonly ok: true; readonly queries: string[] } | { readonly ok: false; readonly message: string } => {
  if (!isJsonObject(args)) {
    return { ok: false, message: 'Arguments must be a JSON object with a non-empty `queries` array.' };
  }
  const raw = args.queries ?? args.query;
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
  if (queries.length === 0) {
    return { ok: false, message: '`queries` must contain at least one non-empty search query string.' };
  }
  return { ok: true, queries };
};

const renderWebQueryGroup = (
  query: string,
  result: WebSearchBackendResult,
  turnIndex: number,
  queryPosition: number,
): {
  readonly group: { readonly query: string; readonly results: PerQueryResultEntry[] };
  readonly chunks: GeminiGenerateContentGroundingChunk[];
} => {
  if (result.type === 'error') {
    return {
      group: {
        query,
        results: [{
          index: `${turnIndex}.${queryPosition}.1`,
          snippet: `Search failed: ${result.message ?? result.errorCode}`,
          sourceTitle: '',
          url: '',
        }],
      },
      chunks: [],
    };
  }
  const chunks: GeminiGenerateContentGroundingChunk[] = [];
  const results: PerQueryResultEntry[] = result.results.map((item, idx) => {
    const domain = extractUrlHostname(item.source);
    chunks.push({
      web: {
        uri: item.source,
        ...(item.title ? { title: item.title } : {}),
        ...(domain !== undefined ? { domain } : {}),
      },
    });
    const body = item.content.map(block => block.text).join('\n').trim();
    const rawSnippet = item.pageAge !== undefined
      ? `(${item.pageAge}) ${body}`.trim()
      : body;
    return {
      index: `${turnIndex}.${queryPosition}.${idx + 1}`,
      snippet: truncatePreservingCodePoints(rawSnippet, MAX_SEARCH_SNIPPET_CHARS),
      sourceTitle: item.title !== '' ? item.title : (domain ?? item.source),
      url: item.source,
    };
  });
  return {
    group: { query, results },
    chunks,
  };
};

interface ImageCandidate {
  readonly query: string;
  readonly rank: number;
  readonly item: WebSearchImageResult;
}

const mediaTypeEssence = (header: string | null): string =>
  (header === null ? '' : header.split(';', 1)[0]!.trim().toLowerCase());

const fetchCompressedImageThumbnail = async (
  imageUrl: string,
  fetchImage: ExternalImageFetcher,
  imageProcessor: ImageProcessor,
  signal: AbortSignal,
): Promise<string | null> => {
  const fetched = await fetchImage(imageUrl, signal);
  if (fetched.type !== 'success') return null;
  const dims = dimensionsFromBytes(fetched.data);
  if (dims === null && !SUPPORTED_IMAGE_MEDIA_TYPES.has(mediaTypeEssence(fetched.mediaType))) {
    return null;
  }
  try {
    const target = dims === null ? null : fitWithin(dims, { maxLongEdge: IMAGE_THUMBNAIL_MAX_LONG_EDGE });
    const webp = await imageProcessor.compressToWebp(fetched.data, target);
    return encodeBase64(webp);
  } catch (error) {
    if (signal.aborted) throw error;
    return null;
  }
};

const expandGoogleSearchHistoryInvocation = createHostedToolHistoryExpander({
  toolTypes: GOOGLE_SEARCH_WEB_TOOL_TYPES,
  invalidReplayMessage: 'Invalid Google Search replay data',
  missingHistoryNotice: 'Prior Google Search results were not preserved in conversation history. Call google_search again if you need them.',
});

const expandGoogleImageSearchHistoryInvocation = createHostedToolHistoryExpander({
  toolTypes: GOOGLE_SEARCH_IMAGE_TOOL_TYPES,
  invalidReplayMessage: 'Invalid Google Image Search replay data',
  missingHistoryNotice: 'Prior Google Image Search results were not preserved in conversation history. Call google_image_search again if you need them.',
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
  const replayOnly = () => (hasServerToolInvocationHistory(payload, GOOGLE_SEARCH_WEB_TOOL_TYPES)
    ? {
        type: 'active' as const,
        baseToolName: WEB_SHIM_TOOL_NAME,
        expandHistoryInvocation: expandGoogleSearchHistoryInvocation,
      }
    : { type: 'inactive' as const });

  if (!hasDeclared) return replayOnly();

  const validated = validateAndExtractGoogleSearchConfig(tools, payload.toolConfig?.retrievalConfig);
  if (!validated.ok) {
    return { type: 'invalid-request', message: validated.message };
  }

  const config = validated.config;
  if (!config.webSearch) return replayOnly();

  const collector = createSearchMetadataCollector();

  return {
    type: 'active',
    baseToolName: WEB_SHIM_TOOL_NAME,
    consumedToolConfigKeys: ['retrievalConfig'] as const,
    expandHistoryInvocation: expandGoogleSearchHistoryInvocation,
    hosted: {
      toolKeys: GOOGLE_SEARCH_HOSTED_TOOL_KEYS,
      buildFunctionDeclaration: buildWebSearchFunctionDeclaration,
      applyToCandidate: collector.applyToCandidate,
      dispatcher: ({ call, loopState, producer }) => {
        const { signal } = producer;
        const turnIndex = loopState.iterationCount;
        const slotId = call.id ?? `gs_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
        const fallbackToolCallArgs = isJsonObject(call.args) ? call.args : {};

        if (turnIndex > ITERATION_CAP) {
          const limitPayload = {
            error: `Web search iteration limit (${ITERATION_CAP}) reached. Summarize what you have already found and answer the user directly.`,
          };
          return {
            id: slotId,
            run: async () => buildHostedToolExecutionResult({
              toolType: 'GOOGLE_SEARCH_WEB',
              toolCallArgs: fallbackToolCallArgs,
              response: limitPayload,
              toolResponse: limitPayload,
            }),
          };
        }

        const parsed = extractQueries(call.args);
        if (!parsed.ok) {
          const invalidPayload = { error: parsed.message };
          return {
            id: slotId,
            run: async () => buildHostedToolExecutionResult({
              toolType: 'GOOGLE_SEARCH_WEB',
              toolCallArgs: fallbackToolCallArgs,
              response: invalidPayload,
              toolResponse: invalidPayload,
            }),
          };
        }

        const { queries } = parsed;
        const toolCallArgs = { queries: [...queries] };
        const sharedRequestOptions = sharedSearchOptionsFromConfig(config, signal);
        const recordMetadata = (groundingChunks: readonly GeminiGenerateContentGroundingChunk[] = []) => () => {
          collector.record({ webSearchQueries: queries, groundingChunks });
        };

        const run = settleHostedToolExecution(
          async () => {
            const configured = await producer.services.localWebSearch.resolveBackend();
            if (configured.type === 'enabled') {
              const apiKeyId = producer.services.auth.apiKey.id;
              const outcomes = await Promise.all(
                queries.map(async query => ({
                  query,
                  result: await producer.services.localWebSearch.search({
                    backend: configured.impl,
                    backendName: configured.backend,
                    keyId: apiKeyId,
                    request: { query, ...sharedRequestOptions },
                  }),
                })),
              );
              const rendered = outcomes.map(({ query, result }, index) =>
                renderWebQueryGroup(query, result, turnIndex, index + 1));
              const groundingChunks = rendered.flatMap(entry => entry.chunks);
              const formatted = formatSearchResults(rendered.map(entry => entry.group));
              return buildHostedToolExecutionResult({
                toolType: 'GOOGLE_SEARCH_WEB',
                toolCallArgs,
                response: { result: formatted },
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
          signal,
        );

        return { id: slotId, run };
      },
    },
  };
};

export const googleImageSearchHostedTool: HostedToolRegistration = ({ payload, model }) => {
  const targetApi = geminiGenerateContentGenerateTargetPicker.pick(model.endpoints);
  if (targetApi === 'geminiGenerateContent' && model.options.geminiGenerateContentWebSearch !== 'shim') {
    return { type: 'inactive' };
  }

  const tools = payload.tools;
  const hasDeclared = Array.isArray(tools) && tools.some(group => group.googleSearch !== undefined);
  const replayOnly = () => (hasServerToolInvocationHistory(payload, GOOGLE_SEARCH_IMAGE_TOOL_TYPES)
    ? {
        type: 'active' as const,
        baseToolName: IMAGE_SHIM_TOOL_NAME,
        expandHistoryInvocation: expandGoogleImageSearchHistoryInvocation,
      }
    : { type: 'inactive' as const });

  if (!hasDeclared) return replayOnly();

  const validated = validateAndExtractGoogleSearchConfig(tools, payload.toolConfig?.retrievalConfig);
  if (!validated.ok) {
    return { type: 'invalid-request', message: validated.message };
  }

  const config = validated.config;
  if (!config.imageSearch) return replayOnly();

  const collector = createSearchMetadataCollector();
  let fetchImage: ExternalImageFetcher | null = null;

  return {
    type: 'active',
    baseToolName: IMAGE_SHIM_TOOL_NAME,
    consumedToolConfigKeys: ['retrievalConfig'] as const,
    expandHistoryInvocation: expandGoogleImageSearchHistoryInvocation,
    hosted: {
      toolKeys: GOOGLE_IMAGE_SEARCH_HOSTED_TOOL_KEYS,
      buildFunctionDeclaration: buildImageSearchFunctionDeclaration,
      applyToCandidate: collector.applyToCandidate,
      dispatcher: ({ call, loopState, producer }) => {
        const { signal } = producer;
        const turnIndex = loopState.iterationCount;
        const slotId = call.id ?? `gi_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
        const fallbackToolCallArgs = isJsonObject(call.args) ? call.args : {};

        if (turnIndex > ITERATION_CAP) {
          const limitPayload = {
            error: `Image search iteration limit (${ITERATION_CAP}) reached. Answer using the images already retrieved.`,
          };
          return {
            id: slotId,
            run: async () => buildHostedToolExecutionResult({
              toolType: 'GOOGLE_SEARCH_IMAGE',
              toolCallArgs: fallbackToolCallArgs,
              response: limitPayload,
              toolResponse: limitPayload,
            }),
          };
        }

        const parsed = extractQueries(call.args);
        if (!parsed.ok) {
          const invalidPayload = { error: parsed.message };
          return {
            id: slotId,
            run: async () => buildHostedToolExecutionResult({
              toolType: 'GOOGLE_SEARCH_IMAGE',
              toolCallArgs: fallbackToolCallArgs,
              response: invalidPayload,
              toolResponse: invalidPayload,
            }),
          };
        }

        const { queries } = parsed;
        const toolCallArgs = { queries: [...queries] };
        const sharedRequestOptions = sharedSearchOptionsFromConfig(config, signal);
        const recordMetadata = (groundingChunks: readonly GeminiGenerateContentGroundingChunk[] = []) => () => {
          collector.record({ imageSearchQueries: queries, groundingChunks });
        };

        const run = settleHostedToolExecution(
          async () => {
            const configured = await producer.services.localWebSearch.resolveBackend();
            if (configured.type === 'enabled') {
              const apiKeyId = producer.services.auth.apiKey.id;
              const outcomes = await Promise.all(
                queries.map(async query => ({
                  query,
                  result: await producer.services.localWebSearch.searchImages({
                    backend: configured.impl,
                    backendName: configured.backend,
                    keyId: apiKeyId,
                    request: { query, ...sharedRequestOptions },
                  }),
                })),
              );

              const errors: Array<{ readonly query: string; readonly error: string }> = [];
              const okOutcomes: Array<{ readonly query: string; readonly images: readonly WebSearchImageResult[] }> = [];
              for (const { query, result } of outcomes) {
                if (result.type === 'error') {
                  errors.push({ query, error: result.message ?? `Image search failed (${result.errorCode}).` });
                } else {
                  okOutcomes.push({ query, images: result.images });
                }
              }

              const candidates: ImageCandidate[] = [];
              const seenImageUrls = new Set<string>();
              const maxLen = okOutcomes.reduce((max, entry) => Math.max(max, entry.images.length), 0);
              for (let idx = 0; idx < maxLen && candidates.length < MAX_IMAGE_CANDIDATES_TO_FETCH; idx += 1) {
                for (const { query, images } of okOutcomes) {
                  const item = images[idx];
                  if (item === undefined || seenImageUrls.has(item.imageUrl)) continue;
                  seenImageUrls.add(item.imageUrl);
                  candidates.push({ query, rank: idx + 1, item });
                  if (candidates.length >= MAX_IMAGE_CANDIDATES_TO_FETCH) break;
                }
              }

              fetchImage ??= createExternalImageFetcher(producer.services.externalResourceFetcher, {
                maxBytes: IMAGE_FETCH_MAX_BYTES,
                timeoutMs: IMAGE_FETCH_TIMEOUT_MS,
              });
              const activeFetcher = fetchImage;
              const fetchedThumbnails = await Promise.all(
                candidates.map(candidate => fetchCompressedImageThumbnail(
                  candidate.item.imageUrl,
                  activeFetcher,
                  producer.services.imageProcessor,
                  signal,
                )),
              );

              const selected: Array<{ readonly candidate: ImageCandidate; readonly base64: string | null }> = [];
              for (const [idx, candidate] of candidates.entries()) {
                const base64 = fetchedThumbnails[idx]!;
                if (base64 === null) continue;
                selected.push({ candidate, base64 });
                if (selected.length >= MAX_IMAGES_PER_CALL) break;
              }
              if (selected.length === 0) {
                for (const candidate of candidates.slice(0, MAX_IMAGES_PER_CALL)) {
                  selected.push({ candidate, base64: null });
                }
              }

              const groundingChunks: GeminiGenerateContentGroundingChunk[] = [];
              const responseParts: GeminiGenerateContentFunctionResponsePart[] = [];
              const entries: Array<Record<string, unknown>> = [];

              for (const { candidate, base64 } of selected) {
                const { query, rank, item } = candidate;
                groundingChunks.push({
                  image: {
                    imageUri: item.imageUrl,
                    ...(item.sourceUrl !== undefined ? { sourceUri: item.sourceUrl } : {}),
                    ...(item.domain !== undefined ? { domain: item.domain } : {}),
                    ...(item.title !== undefined ? { title: item.title } : {}),
                  },
                });
                let filename: string | undefined;
                if (base64 !== null) {
                  filename = `image_${responseParts.length}.webp`;
                  responseParts.push({
                    inlineData: {
                      mimeType: 'image/webp',
                      data: base64,
                      displayName: filename,
                    },
                  });
                }
                entries.push({
                  query,
                  rank,
                  image_url: item.imageUrl,
                  ...(filename !== undefined ? { filename } : {}),
                  ...(item.sourceUrl !== undefined ? { landing_page_url: item.sourceUrl } : {}),
                  ...(item.description !== undefined ? { scene_description: item.description } : {}),
                  ...(item.title !== undefined ? { source_title: item.title } : {}),
                });
              }

              const resultPayload: Record<string, unknown> = {
                result: JSON.stringify(entries),
                ...(errors.length > 0 ? { errors } : {}),
              };
              return buildHostedToolExecutionResult({
                toolType: 'GOOGLE_SEARCH_IMAGE',
                toolCallArgs,
                response: resultPayload,
                responseParts,
                toolResponse: toolCallArgs,
                commitMetadata: recordMetadata(groundingChunks),
              });
            }

            const message = configured.type === 'disabled'
              ? 'Web search is not enabled in Floway search settings.'
              : `Configured web search backend '${configured.backend}' is missing its API credential.`;
            const errorPayload = { error: message };
            return buildHostedToolExecutionResult({
              toolType: 'GOOGLE_SEARCH_IMAGE',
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
