import { isEqual } from 'es-toolkit';

import { getCompiledDataPlane } from '../../../../compiled.ts';
import {
  hasServerToolInvocationHistory,
  hasUrlContextDeclaration,
  URL_CONTEXT_HOSTED_TOOL_KEYS,
  URL_CONTEXT_TOOL_TYPES,
  urlContextHostedToolEnabled,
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
import { isJsonObject } from '@floway-dev/protocols/common';
import type {
  GeminiGenerateContentFunctionDeclaration,
  GeminiGenerateContentGroundingChunk,
  GeminiGenerateContentToolGroup,
} from '@floway-dev/protocols/gemini-generate-content';

const SHIM_TOOL_NAME = 'url_context';
// Official Gemini URL context limit: at most 20 URLs per request.
// https://ai.google.dev/gemini-api/docs/url-context
const MAX_URL_CONTEXT_URLS = 20;
const MAX_URL_CONTEXT_PAGE_BYTES = 65_536;

const URL_RETRIEVAL_STATUS_SUCCESS = 'URL_RETRIEVAL_STATUS_SUCCESS';
const URL_RETRIEVAL_STATUS_ERROR = 'URL_RETRIEVAL_STATUS_ERROR';

interface UrlContextMetadataEntry {
  readonly retrievedUrl: string;
  readonly urlRetrievalStatus: string;
}

interface UrlContextMetadata {
  readonly urlMetadata?: readonly UrlContextMetadataEntry[];
  readonly groundingChunks?: readonly GeminiGenerateContentGroundingChunk[];
}

interface UrlContextReplayData {
  readonly toolCallArgs: Record<string, unknown>;
  readonly response: Record<string, unknown>;
}

const isUrlContextReplayData = (value: unknown): value is UrlContextReplayData =>
  isJsonObject(value)
  && isJsonObject(value.toolCallArgs)
  && isJsonObject(value.response);

const buildUrlContextExecutionResult = (args: {
  readonly toolCallArgs: Record<string, unknown>;
  readonly response: Record<string, unknown>;
  readonly toolResponse?: Record<string, unknown>;
  readonly metadata?: UrlContextMetadata;
}): GeminiHostedToolExecutionReturn => ({
  response: args.response,
  toolType: 'URL_CONTEXT',
  toolCallArgs: args.toolCallArgs,
  ...(args.toolResponse !== undefined ? { toolResponse: args.toolResponse } : {}),
  ...(args.metadata !== undefined ? { metadata: args.metadata } : {}),
  replayData: {
    toolCallArgs: args.toolCallArgs,
    response: args.response,
  } satisfies UrlContextReplayData,
});

const createUrlContextCollector = (): GeminiHostedToolCandidateCollector => {
  const urlMetadata: UrlContextMetadataEntry[] = [];
  const groundingChunks: GeminiGenerateContentGroundingChunk[] = [];
  return {
    record: metadata => {
      const typed = metadata as UrlContextMetadata;
      if (typed.urlMetadata !== undefined) urlMetadata.push(...typed.urlMetadata);
      if (typed.groundingChunks !== undefined) groundingChunks.push(...typed.groundingChunks);
    },
    applyToCandidate: candidate => {
      const groundingMetadata = mergeGroundingMetadata(candidate.groundingMetadata, { groundingChunks });
      const urlContextMetadata = urlMetadata.length === 0
        ? candidate.urlContextMetadata
        : {
            urlMetadata: [
              ...(candidate.urlContextMetadata?.urlMetadata ?? []),
              ...urlMetadata,
            ],
          };
      if (
        groundingMetadata === candidate.groundingMetadata
        && urlContextMetadata === candidate.urlContextMetadata
      ) {
        return candidate;
      }
      return {
        ...candidate,
        ...(groundingMetadata !== undefined ? { groundingMetadata } : {}),
        ...(urlContextMetadata !== undefined ? { urlContextMetadata } : {}),
      };
    },
  };
};

const validateUrlContextDeclarations = (
  tools: readonly GeminiGenerateContentToolGroup[],
): string | null => {
  for (const [index, group] of tools.entries()) {
    if (group.urlContext !== undefined && !isJsonObject(group.urlContext)) {
      return `tools[${index}].urlContext must be an object.`;
    }
  }
  return null;
};

const buildUrlContextFunctionDeclaration = (
  toolName: string,
): GeminiGenerateContentFunctionDeclaration => ({
  name: toolName,
  description: `Retrieve and read the text content of one or more HTTP/HTTPS web page URLs (up to ${MAX_URL_CONTEXT_URLS} URLs per request).`,
  parameters: {
    type: 'OBJECT',
    properties: {
      urls: {
        type: 'ARRAY',
        description: 'Fully-qualified HTTP or HTTPS URLs to retrieve.',
        items: { type: 'STRING' },
      },
    },
    required: ['urls'],
  },
});

const isHttpUrl = (value: string): boolean => {
  try {
    const parsed = new URL(value);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname !== '';
  } catch {
    return false;
  }
};

const canonicalUrlWithoutFragment = (raw: string): string => {
  try {
    const parsed = new URL(raw);
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return raw;
  }
};

const extractUrls = (
  args: Record<string, unknown> | undefined,
): { readonly ok: true; readonly urls: string[] } | { readonly ok: false; readonly message: string } => {
  if (args === undefined || !isJsonObject(args)) {
    return { ok: false, message: 'Arguments must be a JSON object with a non-empty `urls` array of HTTP(S) URLs.' };
  }
  const rawList = Array.isArray(args.urls)
    ? args.urls
    : typeof args.url === 'string'
      ? [args.url]
      : null;
  if (rawList === null) {
    return { ok: false, message: 'Missing required `urls` array of HTTP(S) URLs.' };
  }
  const urls: string[] = [];
  const seen = new Set<string>();
  for (const entry of rawList) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (!isHttpUrl(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    urls.push(trimmed);
  }
  if (urls.length === 0) {
    return { ok: false, message: '`urls` must contain at least one valid HTTP or HTTPS URL.' };
  }
  return { ok: true, urls };
};

const executeAlphaOpenFallback = async (args: {
  readonly producerCtx: GeminiHostedToolProducerContext;
  readonly sessionId: string;
  readonly urls: readonly string[];
}): Promise<GeminiHostedToolExecutionReturn> => {
  const { producerCtx, sessionId, urls } = args;
  const { signal } = producerCtx.producer;
  if (signal.aborted) return abortedHostedToolReturn(signal);

  const pages: Array<Record<string, unknown>> = [];
  const urlMetadata: UrlContextMetadataEntry[] = [];
  const groundingChunks: GeminiGenerateContentGroundingChunk[] = [];

  for (const url of urls) {
    if (signal.aborted) return abortedHostedToolReturn(signal);
    const res = await producerCtx.runSubRequest(getCompiledDataPlane().subRequests.alphaSearch, {
      'inbound.http.headers': [],
      payload: {
        id: sessionId,
        input: [],
        commands: { open: [{ ref_id: url }] },
        settings: {},
      },
    });
    if (!res.response.ok) {
      const error = res.response.error;
      if (error.kind === 'aborted') {
        return { aborted: true, ...(error.reason === undefined ? {} : { reason: error.reason }) };
      }
      if (signal.aborted) return abortedHostedToolReturn(signal);
      pages.push({ url, status: URL_RETRIEVAL_STATUS_ERROR, error: formatSubRequestOperationError(error) });
      urlMetadata.push({ retrievedUrl: url, urlRetrievalStatus: URL_RETRIEVAL_STATUS_ERROR });
      continue;
    }
    const body = res.response.value.body;
    if (body.kind !== 'json' || !isJsonObject(body.value) || typeof body.value.output !== 'string') {
      pages.push({ url, status: URL_RETRIEVAL_STATUS_ERROR, error: 'Unexpected page fetch response.' });
      urlMetadata.push({ retrievedUrl: url, urlRetrievalStatus: URL_RETRIEVAL_STATUS_ERROR });
      continue;
    }
    pages.push({ url, status: URL_RETRIEVAL_STATUS_SUCCESS, content: body.value.output });
    urlMetadata.push({ retrievedUrl: url, urlRetrievalStatus: URL_RETRIEVAL_STATUS_SUCCESS });
    const domain = extractHostname(url);
    groundingChunks.push({ web: { uri: url, ...(domain !== undefined ? { domain } : {}) } });
  }

  return buildUrlContextExecutionResult({
    toolCallArgs: { urls: [...urls] },
    response: { pages },
    toolResponse: { urlMetadata },
    metadata: {
      urlMetadata,
      ...(groundingChunks.length > 0 ? { groundingChunks } : {}),
    },
  });
};

const expandUrlContextHistoryInvocation = (
  invocation: GeminiHostedToolHistoryInvocation,
  replay?: { readonly data: unknown },
): GeminiHostedToolHistoryExpansion | undefined => {
  if (!URL_CONTEXT_TOOL_TYPES.includes(invocation.toolType as (typeof URL_CONTEXT_TOOL_TYPES)[number])) {
    return undefined;
  }
  if (replay !== undefined) {
    if (!isUrlContextReplayData(replay.data)) {
      throw new TypeError('Invalid URL Context replay data');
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
      notice: 'Prior URL context contents were not preserved in conversation history. Call url_context again if you need them.',
    },
  };
};

export const urlContextHostedTool: GeminiHostedToolRegistration = async ({ payload, model, scope }) => {
  const targetApi = geminiGenerateContentGenerateTargetPicker.pick(model.endpoints);
  if (!urlContextHostedToolEnabled(targetApi, model.options)) {
    return { type: 'inactive' };
  }

  const hasDeclared = hasUrlContextDeclaration(payload);
  const hasReplay = hasServerToolInvocationHistory(payload, URL_CONTEXT_TOOL_TYPES);
  if (!hasDeclared && !hasReplay) return { type: 'inactive' };

  const validationError = validateUrlContextDeclarations(payload.tools ?? []);
  if (validationError !== null) {
    return { type: 'invalid-request', message: validationError };
  }

  const webSearchConfig = await scope.services.localWebSearch.loadConfig();
  const passthroughAlpha = webSearchConfig.passthroughOpenAiSearch.enabled;
  const apiKeyId = scope.services.auth.apiKey.id;
  const sessionId = crypto.randomUUID();
  let fetchedUrlCount = 0;

  return {
    type: 'active',
    baseToolName: SHIM_TOOL_NAME,
    expandHistoryInvocation: expandUrlContextHistoryInvocation,
    ...(hasDeclared
      ? {
          hosted: {
            toolKeys: URL_CONTEXT_HOSTED_TOOL_KEYS,
            toolTypes: URL_CONTEXT_TOOL_TYPES,
            buildFunctionDeclaration: buildUrlContextFunctionDeclaration,
            createCollector: createUrlContextCollector,
            dispatcher: ({ call, producerCtx }) => {
              const { signal } = producerCtx.producer;
              const slotId = call.id ?? `uc_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;

              const parsed = extractUrls(call.args);
              if (!parsed.ok) {
                const invalidPayload = { error: parsed.message };
                return {
                  id: slotId,
                  run: async () => buildUrlContextExecutionResult({
                    toolCallArgs: call.args ?? {},
                    response: invalidPayload,
                    toolResponse: invalidPayload,
                  }),
                };
              }

              const remaining = MAX_URL_CONTEXT_URLS - fetchedUrlCount;
              if (remaining <= 0) {
                const limitPayload = {
                  error: `URL context limit (${MAX_URL_CONTEXT_URLS} URLs per request) reached. Answer using the pages already retrieved.`,
                };
                return {
                  id: slotId,
                  run: async () => buildUrlContextExecutionResult({
                    toolCallArgs: { urls: parsed.urls },
                    response: limitPayload,
                    toolResponse: limitPayload,
                  }),
                };
              }

              const urlsToFetch = parsed.urls.slice(0, remaining);
              const skippedCount = parsed.urls.length - urlsToFetch.length;
              fetchedUrlCount += urlsToFetch.length;

              const run = settleHostedToolExecution(
                async () => {
                  const configured = await producerCtx.producer.services.localWebSearch.resolveBackend();
                  if (configured.type === 'enabled') {
                    const fetched = await producerCtx.producer.services.localWebSearch.fetchPage({
                      backend: configured.impl,
                      backendName: configured.backend,
                      keyId: apiKeyId,
                      request: { urls: urlsToFetch, maxBytes: MAX_URL_CONTEXT_PAGE_BYTES, signal },
                    });
                    if (signal.aborted) return abortedHostedToolReturn(signal);

                    if (fetched.type === 'error') {
                      const errorPayload = {
                        error: fetched.message ?? `URL retrieval failed (${fetched.errorCode}).`,
                      };
                      const errorMetadata = urlsToFetch.map(retrievedUrl => ({
                        retrievedUrl,
                        urlRetrievalStatus: URL_RETRIEVAL_STATUS_ERROR,
                      }));
                      return buildUrlContextExecutionResult({
                        toolCallArgs: { urls: urlsToFetch },
                        response: errorPayload,
                        toolResponse: errorPayload,
                        metadata: { urlMetadata: errorMetadata },
                      });
                    }

                    // Match returned pages by exact URL first, then canonical
                    // URL without fragment (handling provider canonicalization).
                    const exactPageByUrl = new Map(fetched.pages.map(page => [page.url, page]));
                    const canonicalPageByUrl = new Map(fetched.pages.map(page => [canonicalUrlWithoutFragment(page.url), page]));
                    const failureByUrl = new Map(fetched.failures.map(f => [f.url, f]));
                    const usedPages = new Set<(typeof fetched.pages)[number]>();

                    const pages: Array<Record<string, unknown>> = [];
                    const urlMetadata: UrlContextMetadataEntry[] = [];
                    const groundingChunks: GeminiGenerateContentGroundingChunk[] = [];

                    for (const url of urlsToFetch) {
                      let page = exactPageByUrl.get(url) ?? canonicalPageByUrl.get(canonicalUrlWithoutFragment(url));
                      if (page === undefined && urlsToFetch.length === 1 && fetched.pages.length === 1) {
                        page = fetched.pages[0];
                      }
                      if (page !== undefined && !usedPages.has(page)) {
                        usedPages.add(page);
                        pages.push({
                          url: page.url,
                          status: URL_RETRIEVAL_STATUS_SUCCESS,
                          ...(page.title ? { title: page.title } : {}),
                          content: page.content,
                          ...(page.truncated ? { truncated: true } : {}),
                        });
                        urlMetadata.push({
                          retrievedUrl: url,
                          urlRetrievalStatus: URL_RETRIEVAL_STATUS_SUCCESS,
                        });
                        const domain = extractHostname(page.url);
                        groundingChunks.push({
                          web: {
                            uri: page.url,
                            ...(page.title ? { title: page.title } : {}),
                            ...(domain !== undefined ? { domain } : {}),
                          },
                        });
                      } else {
                        const failure = failureByUrl.get(url);
                        pages.push({
                          url,
                          status: URL_RETRIEVAL_STATUS_ERROR,
                          error: failure?.message ?? `Failed to retrieve URL (${failure?.errorCode ?? 'unavailable'}).`,
                        });
                        urlMetadata.push({
                          retrievedUrl: url,
                          urlRetrievalStatus: URL_RETRIEVAL_STATUS_ERROR,
                        });
                      }
                    }

                    const responsePayload: Record<string, unknown> = {
                      pages,
                      ...(skippedCount > 0
                        ? { warning: `Skipped ${skippedCount} URL(s) due to the ${MAX_URL_CONTEXT_URLS}-URL per-request limit.` }
                        : {}),
                    };
                    return buildUrlContextExecutionResult({
                      toolCallArgs: { urls: urlsToFetch },
                      response: responsePayload,
                      toolResponse: { urlMetadata },
                      metadata: {
                        urlMetadata,
                        ...(groundingChunks.length > 0 ? { groundingChunks } : {}),
                      },
                    });
                  }

                  if (passthroughAlpha) {
                    return await executeAlphaOpenFallback({ producerCtx, sessionId, urls: urlsToFetch });
                  }

                  const message = configured.type === 'disabled'
                    ? 'URL context retrieval requires an enabled web search backend in Floway search settings.'
                    : `Configured web search backend '${configured.backend}' is missing its API credential.`;
                  const errorPayload = { error: message };
                  return buildUrlContextExecutionResult({
                    toolCallArgs: { urls: urlsToFetch },
                    response: errorPayload,
                    toolResponse: errorPayload,
                    metadata: {
                      urlMetadata: urlsToFetch.map(retrievedUrl => ({
                        retrievedUrl,
                        urlRetrievalStatus: URL_RETRIEVAL_STATUS_ERROR,
                      })),
                    },
                  });
                },
                error => {
                  const errorPayload = { error: `URL retrieval failed: ${errorMessage(error)}` };
                  return buildUrlContextExecutionResult({
                    toolCallArgs: { urls: [...urlsToFetch] },
                    response: errorPayload,
                    toolResponse: errorPayload,
                    ...(urlsToFetch.length > 0
                      ? {
                          metadata: {
                            urlMetadata: urlsToFetch.map(retrievedUrl => ({
                              retrievedUrl,
                              urlRetrievalStatus: URL_RETRIEVAL_STATUS_ERROR,
                            })),
                          },
                        }
                      : {}),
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
