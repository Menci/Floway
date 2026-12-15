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
  indexByKey: Map<string, number>,
  chunk: GeminiGenerateContentGroundingChunk,
): void => {
  const webUri = chunk.web?.uri;
  if (typeof webUri === 'string' && webUri.length > 0) {
    const key = `web:${webUri}`;
    const existing = indexByKey.get(key);
    if (existing !== undefined) {
      const existingWeb = chunks[existing]!.web;
      const nextTitle = existingWeb?.title ?? chunk.web?.title;
      const nextDomain = existingWeb?.domain ?? chunk.web?.domain;
      if (nextTitle !== existingWeb?.title || nextDomain !== existingWeb?.domain) {
        chunks[existing] = {
          web: {
            uri: webUri,
            ...(nextTitle !== undefined ? { title: nextTitle } : {}),
            ...(nextDomain !== undefined ? { domain: nextDomain } : {}),
          },
        };
      }
      return;
    }
    indexByKey.set(key, chunks.length);
    chunks.push(chunk);
    return;
  }

  const imageUri = chunk.image?.imageUri;
  if (typeof imageUri === 'string' && imageUri.length > 0) {
    const key = `image:${imageUri}`;
    const existing = indexByKey.get(key);
    if (existing !== undefined) {
      const existingImage = chunks[existing]!.image;
      const nextSourceUri = existingImage?.sourceUri ?? chunk.image?.sourceUri;
      const nextDomain = existingImage?.domain ?? chunk.image?.domain;
      const nextTitle = existingImage?.title ?? chunk.image?.title;
      if (
        nextSourceUri !== existingImage?.sourceUri
        || nextDomain !== existingImage?.domain
        || nextTitle !== existingImage?.title
      ) {
        chunks[existing] = {
          image: {
            imageUri,
            ...(nextSourceUri !== undefined ? { sourceUri: nextSourceUri } : {}),
            ...(nextDomain !== undefined ? { domain: nextDomain } : {}),
            ...(nextTitle !== undefined ? { title: nextTitle } : {}),
          },
        };
      }
      return;
    }
    indexByKey.set(key, chunks.length);
    chunks.push(chunk);
    return;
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
    readonly imageSearchQueries?: readonly string[];
    readonly groundingChunks?: readonly GeminiGenerateContentGroundingChunk[];
  },
): GeminiGenerateContentGroundingMetadata | undefined => {
  const hasIncomingWebQueries = (incoming.webSearchQueries?.length ?? 0) > 0;
  const hasIncomingImageQueries = (incoming.imageSearchQueries?.length ?? 0) > 0;
  const hasIncomingChunks = (incoming.groundingChunks?.length ?? 0) > 0;
  if (!hasIncomingWebQueries && !hasIncomingImageQueries && !hasIncomingChunks) return existing;

  const chunks: GeminiGenerateContentGroundingChunk[] = [];
  const indexByKey = new Map<string, number>();
  for (const chunk of existing?.groundingChunks ?? []) {
    appendGroundingChunk(chunks, indexByKey, chunk);
  }
  for (const chunk of incoming.groundingChunks ?? []) {
    appendGroundingChunk(chunks, indexByKey, chunk);
  }

  const webSearchQueries = [
    ...(existing?.webSearchQueries ?? []),
    ...(incoming.webSearchQueries ?? []),
  ];
  const imageSearchQueries = [
    ...(existing?.imageSearchQueries ?? []),
    ...(incoming.imageSearchQueries ?? []),
  ];

  return {
    ...existing,
    ...(webSearchQueries.length > 0 ? { webSearchQueries } : {}),
    ...(imageSearchQueries.length > 0 ? { imageSearchQueries } : {}),
    ...(chunks.length > 0 ? { groundingChunks: chunks } : {}),
  };
};
