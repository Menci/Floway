import type { GeminiHostedToolExecutionReturn } from './index.ts';
import type { OpenAIErrorBodyEx } from '@floway-dev/protocols/common';
import type {
  GeminiGenerateContentGroundingChunk,
  GeminiGenerateContentGroundingMetadata,
} from '@floway-dev/protocols/gemini-generate-content';
import { formatBufferedBodySnippet, type OperationError } from '@floway-dev/upstream';

export const errorMessage = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error));

export const extractHostname = (uri: string): string | undefined => {
  try {
    const hostname = new URL(uri).hostname;
    return hostname === '' ? undefined : hostname;
  } catch {
    return undefined;
  }
};

export const abortedHostedToolReturn = (signal: AbortSignal): GeminiHostedToolExecutionReturn => ({
  aborted: true,
  ...(signal.reason === undefined ? {} : { reason: signal.reason }),
});

export const formatSubRequestOperationError = (
  error: Exclude<OperationError<OpenAIErrorBodyEx>, { readonly kind: 'aborted' }>,
): string => {
  if (error.kind === 'transport') return errorMessage(error.error);
  if (error.kind === 'protocol') return error.error.error.message;
  if (error.body.kind === 'text') return error.body.text;
  if (error.body.kind === 'json') return JSON.stringify(error.body.value);
  return formatBufferedBodySnippet(error.body);
};

// Starts hosted-tool I/O eagerly on dispatch so parallel server calls run
// concurrently while preserving abort propagation and converting unexpected
// backend failures into structured tool responses.
export const settleHostedToolExecution = (
  run: () => Promise<GeminiHostedToolExecutionReturn>,
  onError: (error: unknown) => GeminiHostedToolExecutionReturn,
  signal: AbortSignal,
): (() => Promise<GeminiHostedToolExecutionReturn>) => {
  if (signal.aborted) {
    const aborted = Promise.resolve(abortedHostedToolReturn(signal));
    return () => aborted;
  }
  const handleError = (error: unknown): GeminiHostedToolExecutionReturn =>
    (signal.aborted ? abortedHostedToolReturn(signal) : onError(error));
  let promise: Promise<GeminiHostedToolExecutionReturn>;
  try {
    promise = run().then(
      outcome => (signal.aborted && !('aborted' in outcome) ? abortedHostedToolReturn(signal) : outcome),
      handleError,
    );
  } catch (error) {
    promise = Promise.resolve(handleError(error));
  }
  return () => promise;
};

const appendGroundingChunk = (
  chunks: GeminiGenerateContentGroundingChunk[],
  indexByUri: Map<string, number>,
  chunk: GeminiGenerateContentGroundingChunk,
): void => {
  const uri = chunk.web?.uri;
  if (typeof uri === 'string' && uri.length > 0) {
    const existing = indexByUri.get(uri);
    if (existing !== undefined) {
      const existingWeb = chunks[existing]!.web;
      const nextTitle = existingWeb?.title ?? chunk.web?.title;
      const nextDomain = existingWeb?.domain ?? chunk.web?.domain;
      if (nextTitle !== existingWeb?.title || nextDomain !== existingWeb?.domain) {
        chunks[existing] = {
          web: {
            uri,
            ...(nextTitle !== undefined ? { title: nextTitle } : {}),
            ...(nextDomain !== undefined ? { domain: nextDomain } : {}),
          },
        };
      }
      return;
    }
    indexByUri.set(uri, chunks.length);
  }
  chunks.push(chunk);
};

// Appends shimmed queries and deduplicated grounding chunks onto an existing
// `groundingMetadata` object while keeping existing chunk indices intact so any
// upstream `groundingSupports[].groundingChunkIndices` remain valid.
export const mergeGroundingMetadata = (
  existing: GeminiGenerateContentGroundingMetadata | undefined,
  incoming: {
    readonly webSearchQueries?: readonly string[];
    readonly groundingChunks?: readonly GeminiGenerateContentGroundingChunk[];
  },
): GeminiGenerateContentGroundingMetadata | undefined => {
  const hasIncomingQueries = (incoming.webSearchQueries?.length ?? 0) > 0;
  const hasIncomingChunks = (incoming.groundingChunks?.length ?? 0) > 0;
  if (!hasIncomingQueries && !hasIncomingChunks) return existing;

  const chunks: GeminiGenerateContentGroundingChunk[] = [];
  const indexByUri = new Map<string, number>();
  for (const chunk of existing?.groundingChunks ?? []) {
    appendGroundingChunk(chunks, indexByUri, chunk);
  }
  for (const chunk of incoming.groundingChunks ?? []) {
    appendGroundingChunk(chunks, indexByUri, chunk);
  }

  const webSearchQueries = [
    ...(existing?.webSearchQueries ?? []),
    ...(incoming.webSearchQueries ?? []),
  ];

  return {
    ...existing,
    ...(webSearchQueries.length > 0 ? { webSearchQueries } : {}),
    ...(chunks.length > 0 ? { groundingChunks: chunks } : {}),
  };
};
