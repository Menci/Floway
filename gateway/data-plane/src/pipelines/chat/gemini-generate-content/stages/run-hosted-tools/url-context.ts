import { geminiGenerateContentGenerateTargetPicker } from '../../lib/shape.ts';
import type { HostedToolRegistration } from './index.ts';
import {
  buildHostedToolExecutionResult,
  createHostedToolHistoryExpander,
  formatSearchResults,
  hasServerToolInvocationHistory,
  HOSTED_TOOL_ITERATION_CAP,
  mergeGroundingMetadata,
  settleHostedToolExecution,
  type PerQueryResultEntry,
} from './shared.ts';
import { extractUrlHostname } from '@floway-dev/gateway-web-search';
import { isJsonObject } from '@floway-dev/protocols/common';
import type {
  GeminiGenerateContentCandidate,
  GeminiGenerateContentFunctionDeclaration,
  GeminiGenerateContentGroundingChunk,
  GeminiGenerateContentToolGroup,
} from '@floway-dev/protocols/gemini-generate-content';

// Cross-protocol safe spelling for Gemini's native `google:browse` built-in tool
// (OpenAI and Anthropic reject `:` in bare function names).
// https://github.com/asgeirtj/system_prompts_leaks/blob/a0abff29b629311822fc2b2cfd47cb3434ed2096/Google/gemini-3.1-pro-api.md#L39-L61
const SHIM_TOOL_NAME = 'google_browse';
// Gemini per-request URL context limit.
// https://ai.google.dev/gemini-api/docs/url-context
const MAX_URL_CONTEXT_URLS = 20;
const MAX_URL_CONTEXT_PAGE_BYTES = 65_536;

// https://github.com/googleapis/googleapis/blob/f7faad9042530b8788756b632ac678aa3c394301/google/cloud/aiplatform/v1beta1/content.proto#L720-L738
// https://github.com/googleapis/js-genai/blob/904d7ab12c42df6fd841e3b44f8ad0c63e828449/src/types.ts#L755-L777
const URL_RETRIEVAL_STATUS_SUCCESS = 'URL_RETRIEVAL_STATUS_SUCCESS';
const URL_RETRIEVAL_STATUS_ERROR = 'URL_RETRIEVAL_STATUS_ERROR';

const URL_CONTEXT_HOSTED_TOOL_KEYS = [
  'urlContext',
] as const satisfies readonly (keyof GeminiGenerateContentToolGroup)[];

// https://github.com/googleapis/js-genai/blob/904d7ab12c42df6fd841e3b44f8ad0c63e828449/src/types.ts#L63-L66
const URL_CONTEXT_TOOL_TYPE = 'URL_CONTEXT';
const URL_CONTEXT_TOOL_TYPES: readonly string[] = [URL_CONTEXT_TOOL_TYPE];

interface UrlContextMetadataEntry {
  readonly retrievedUrl: string;
  readonly urlRetrievalStatus: string;
}

interface UrlContextMetadata {
  readonly urlMetadata: readonly UrlContextMetadataEntry[];
  readonly groundingChunks?: readonly GeminiGenerateContentGroundingChunk[];
}

const createUrlContextCollector = () => {
  const urlMetadata: UrlContextMetadataEntry[] = [];
  const groundingChunks: GeminiGenerateContentGroundingChunk[] = [];
  return {
    record: (metadata: UrlContextMetadata): void => {
      urlMetadata.push(...metadata.urlMetadata);
      if (metadata.groundingChunks !== undefined) groundingChunks.push(...metadata.groundingChunks);
    },
    applyToCandidate: (candidate: GeminiGenerateContentCandidate): GeminiGenerateContentCandidate => {
      if (urlMetadata.length === 0) return candidate;
      const groundingMetadata = mergeGroundingMetadata(candidate.groundingMetadata, { groundingChunks });
      return {
        ...candidate,
        ...(groundingMetadata !== undefined ? { groundingMetadata } : {}),
        urlContextMetadata: {
          urlMetadata: [
            ...(candidate.urlContextMetadata?.urlMetadata ?? []),
            ...urlMetadata,
          ],
        },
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

// https://github.com/asgeirtj/system_prompts_leaks/blob/a0abff29b629311822fc2b2cfd47cb3434ed2096/Google/gemini-3.1-pro-api.md#L39-L61
const buildUrlContextFunctionDeclaration = (
  toolName: string,
): GeminiGenerateContentFunctionDeclaration => ({
  name: toolName,
  description: 'Extract all content from the given list of URLs.',
  parameters: {
    type: 'OBJECT',
    properties: {
      urls: {
        type: 'ARRAY',
        description: 'The list of URLs to extract content from',
        items: { type: 'STRING' },
      },
    },
    required: ['urls'],
  },
});

const isHttpUrl = (value: string): boolean => {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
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
  if (!isJsonObject(args)) {
    return { ok: false, message: 'Arguments must be a JSON object with a non-empty `urls` array of HTTP(S) URLs.' };
  }
  const raw = args.urls ?? args.url;
  const rawList = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? [raw]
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

const expandUrlContextHistoryInvocation = createHostedToolHistoryExpander({
  toolTypes: URL_CONTEXT_TOOL_TYPES,
  invalidReplayMessage: 'Invalid URL Context replay data',
  missingHistoryNotice: 'Prior URL context contents were not preserved in conversation history. Call google_browse again if you need them.',
});

export const urlContextHostedTool: HostedToolRegistration = ({ payload, model }) => {
  const targetApi = geminiGenerateContentGenerateTargetPicker.pick(model.endpoints);
  if (targetApi === 'geminiGenerateContent' && model.options.geminiGenerateContentUrlContext !== 'shim') {
    return { type: 'ok', tools: [] };
  }

  const tools = payload.tools;
  const hasDeclared = Array.isArray(tools) && tools.some(group => group.urlContext !== undefined);
  if (!hasDeclared) {
    if (!hasServerToolInvocationHistory(payload, URL_CONTEXT_TOOL_TYPES)) {
      return { type: 'ok', tools: [] };
    }
    return {
      type: 'ok',
      tools: [{
        baseToolName: SHIM_TOOL_NAME,
        expandHistoryInvocation: expandUrlContextHistoryInvocation,
      }],
    };
  }

  const validationError = validateUrlContextDeclarations(tools);
  if (validationError !== null) {
    return { type: 'invalid-request', message: validationError };
  }

  const collector = createUrlContextCollector();
  let fetchedUrlCount = 0;

  return {
    type: 'ok',
    tools: [{
      baseToolName: SHIM_TOOL_NAME,
      expandHistoryInvocation: expandUrlContextHistoryInvocation,
      hosted: {
        toolKeys: URL_CONTEXT_HOSTED_TOOL_KEYS,
        buildFunctionDeclaration: buildUrlContextFunctionDeclaration,
        applyToCandidate: collector.applyToCandidate,
        dispatcher: ({ call, loopState, producer }) => {
          const { signal } = producer;
          const turnIndex = loopState.iterationCount;
          const slotId = call.id ?? `uc_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
          const fallbackToolCallArgs = isJsonObject(call.args) ? call.args : {};

          if (turnIndex > HOSTED_TOOL_ITERATION_CAP) {
            const limitPayload = {
              error: `URL context iteration limit (${HOSTED_TOOL_ITERATION_CAP}) reached. Answer using the pages already retrieved.`,
            };
            return {
              id: slotId,
              run: async () => buildHostedToolExecutionResult({
                toolType: URL_CONTEXT_TOOL_TYPE,
                toolCallArgs: fallbackToolCallArgs,
                response: limitPayload,
                toolResponse: limitPayload,
              }),
            };
          }

          const parsed = extractUrls(call.args);
          if (!parsed.ok) {
            const invalidPayload = { error: parsed.message };
            return {
              id: slotId,
              run: async () => buildHostedToolExecutionResult({
                toolType: URL_CONTEXT_TOOL_TYPE,
                toolCallArgs: fallbackToolCallArgs,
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
              run: async () => buildHostedToolExecutionResult({
                toolType: URL_CONTEXT_TOOL_TYPE,
                toolCallArgs: { urls: parsed.urls },
                response: limitPayload,
                toolResponse: limitPayload,
              }),
            };
          }

          const urlsToFetch = parsed.urls.slice(0, remaining);
          const skippedCount = parsed.urls.length - urlsToFetch.length;
          fetchedUrlCount += urlsToFetch.length;

          const buildBatchErrorResult = (message: string) => {
            const errorPayload = { error: message };
            const urlMetadata = urlsToFetch.map(retrievedUrl => ({
              retrievedUrl,
              urlRetrievalStatus: URL_RETRIEVAL_STATUS_ERROR,
            }));
            return buildHostedToolExecutionResult({
              toolType: URL_CONTEXT_TOOL_TYPE,
              toolCallArgs: { urls: urlsToFetch },
              response: errorPayload,
              toolResponse: errorPayload,
              commitMetadata: () => collector.record({ urlMetadata }),
            });
          };

          const run = settleHostedToolExecution(
            async () => {
              const configured = await producer.services.localWebSearch.resolveBackend();
              if (configured.type === 'enabled') {
                const fetched = await producer.services.localWebSearch.fetchPage({
                  backend: configured.impl,
                  backendName: configured.backend,
                  keyId: producer.services.auth.apiKey.id,
                  request: { urls: urlsToFetch, maxBytes: MAX_URL_CONTEXT_PAGE_BYTES, signal },
                });

                if (fetched.type === 'error') {
                  return buildBatchErrorResult(fetched.message ?? `URL retrieval failed (${fetched.errorCode}).`);
                }

                // Fetch backends may return a canonicalized or post-redirect `page.url` that differs from the requested URL.
                const exactPageByUrl = new Map(fetched.pages.map(page => [page.url, page]));
                const canonicalPageByUrl = new Map(fetched.pages.map(page => [canonicalUrlWithoutFragment(page.url), page]));
                const failureByUrl = new Map(fetched.failures.map(f => [f.url, f]));

                const results: PerQueryResultEntry[] = [];
                const urlMetadata: UrlContextMetadataEntry[] = [];
                const groundingChunks: GeminiGenerateContentGroundingChunk[] = [];

                for (const [idx, url] of urlsToFetch.entries()) {
                  let page = exactPageByUrl.get(url) ?? canonicalPageByUrl.get(canonicalUrlWithoutFragment(url));
                  if (page === undefined && urlsToFetch.length === 1 && fetched.pages.length === 1) {
                    page = fetched.pages[0];
                  }
                  const entryIndex = `${turnIndex}.${idx + 1}`;
                  if (page !== undefined) {
                    const snippet = page.truncated
                      ? `${page.content}\n\n[Content truncated at ${MAX_URL_CONTEXT_PAGE_BYTES} bytes.]`
                      : page.content;
                    results.push({
                      index: entryIndex,
                      snippet,
                      sourceTitle: page.title !== undefined && page.title !== '' ? page.title : page.url,
                      url: page.url,
                    });
                    urlMetadata.push({
                      retrievedUrl: url,
                      urlRetrievalStatus: URL_RETRIEVAL_STATUS_SUCCESS,
                    });
                    const domain = extractUrlHostname(page.url);
                    groundingChunks.push({
                      web: {
                        uri: page.url,
                        ...(page.title ? { title: page.title } : {}),
                        ...(domain !== undefined ? { domain } : {}),
                      },
                    });
                  } else {
                    const failure = failureByUrl.get(url);
                    const reason = failure?.message ?? failure?.errorCode ?? 'unavailable';
                    // Follows Vertex AI's `google:browse` refusal prefix while surfacing the backend failure reason.
                    results.push({
                      index: entryIndex,
                      snippet: `I'm sorry. I'm not able to access the website(s) you've provided (${reason}).`,
                      sourceTitle: url,
                      url,
                    });
                    urlMetadata.push({
                      retrievedUrl: url,
                      urlRetrievalStatus: URL_RETRIEVAL_STATUS_ERROR,
                    });
                  }
                }

                const responsePayload: Record<string, unknown> = {
                  result: formatSearchResults([{ results }]),
                  ...(skippedCount > 0
                    ? { warning: `Skipped ${skippedCount} URL(s) due to the ${MAX_URL_CONTEXT_URLS}-URL per-request limit.` }
                    : {}),
                };
                return buildHostedToolExecutionResult({
                  toolType: URL_CONTEXT_TOOL_TYPE,
                  toolCallArgs: { urls: urlsToFetch },
                  response: responsePayload,
                  toolResponse: { urlMetadata },
                  commitMetadata: () => collector.record({
                    urlMetadata,
                    ...(groundingChunks.length > 0 ? { groundingChunks } : {}),
                  }),
                });
              }

              const message = configured.type === 'disabled'
                ? 'URL context retrieval requires an enabled web search backend in Floway search settings.'
                : `Configured web search backend '${configured.backend}' is missing its API credential.`;
              return buildBatchErrorResult(message);
            },
            signal,
          );

          return { id: slotId, run };
        },
      },
    }],
  };
};
