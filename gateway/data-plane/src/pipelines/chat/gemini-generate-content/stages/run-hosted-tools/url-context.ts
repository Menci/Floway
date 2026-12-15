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
import { extractUrlHostname } from '@floway-dev/gateway-web-search';
import { isJsonObject } from '@floway-dev/protocols/common';
import type {
  GeminiGenerateContentCandidate,
  GeminiGenerateContentFunctionDeclaration,
  GeminiGenerateContentGroundingChunk,
  GeminiGenerateContentToolGroup,
} from '@floway-dev/protocols/gemini-generate-content';

const SHIM_TOOL_NAME = 'url_context';
// Gemini per-request URL context limit.
// https://ai.google.dev/gemini-api/docs/url-context
const MAX_URL_CONTEXT_URLS = 20;
const MAX_URL_CONTEXT_PAGE_BYTES = 65_536;

const URL_RETRIEVAL_STATUS_SUCCESS = 'URL_RETRIEVAL_STATUS_SUCCESS';
const URL_RETRIEVAL_STATUS_ERROR = 'URL_RETRIEVAL_STATUS_ERROR';

const URL_CONTEXT_HOSTED_TOOL_KEYS = [
  'urlContext',
] as const satisfies readonly (keyof GeminiGenerateContentToolGroup)[];

const URL_CONTEXT_TOOL_TYPES: readonly string[] = ['URL_CONTEXT'];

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

const expandUrlContextHistoryInvocation = createHostedToolHistoryExpander({
  toolTypes: URL_CONTEXT_TOOL_TYPES,
  invalidReplayMessage: 'Invalid URL Context replay data',
  missingHistoryNotice: 'Prior URL context contents were not preserved in conversation history. Call url_context again if you need them.',
});

export const urlContextHostedTool: HostedToolRegistration = ({ payload, model }) => {
  const targetApi = geminiGenerateContentGenerateTargetPicker.pick(model.endpoints);
  if (targetApi === 'geminiGenerateContent' && model.options.geminiGenerateContentUrlContext !== 'shim') {
    return { type: 'inactive' };
  }

  const tools = payload.tools;
  const hasDeclared = Array.isArray(tools) && tools.some(group => group.urlContext !== undefined);
  if (!hasDeclared) {
    if (!hasServerToolInvocationHistory(payload, URL_CONTEXT_TOOL_TYPES)) {
      return { type: 'inactive' };
    }
    return {
      type: 'active',
      baseToolName: SHIM_TOOL_NAME,
      expandHistoryInvocation: expandUrlContextHistoryInvocation,
    };
  }

  const validationError = validateUrlContextDeclarations(tools);
  if (validationError !== null) {
    return { type: 'invalid-request', message: validationError };
  }

  const collector = createUrlContextCollector();
  let fetchedUrlCount = 0;

  return {
    type: 'active',
    baseToolName: SHIM_TOOL_NAME,
    expandHistoryInvocation: expandUrlContextHistoryInvocation,
    hosted: {
      toolKeys: URL_CONTEXT_HOSTED_TOOL_KEYS,
      buildFunctionDeclaration: buildUrlContextFunctionDeclaration,
      applyToCandidate: collector.applyToCandidate,
      dispatcher: ({ call, producer }) => {
        const { signal } = producer;
        const slotId = call.id ?? `uc_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;

        const parsed = extractUrls(call.args);
        if (!parsed.ok) {
          const invalidPayload = { error: parsed.message };
          return {
            id: slotId,
            run: async () => buildHostedToolExecutionResult({
              toolType: 'URL_CONTEXT',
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
            run: async () => buildHostedToolExecutionResult({
              toolType: 'URL_CONTEXT',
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
            toolType: 'URL_CONTEXT',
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
              return buildHostedToolExecutionResult({
                toolType: 'URL_CONTEXT',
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
          error => buildBatchErrorResult(`URL retrieval failed: ${errorMessage(error)}`),
          signal,
        );

        return { id: slotId, run };
      },
    },
  };
};
