import { isEqual } from 'es-toolkit';

import type {
  HostedToolExecutionResult,
  HostedToolExecutionReturn,
  HostedToolHistoryExpansion,
  HostedToolHistoryInvocation,
} from './index.ts';
import { isJsonObject, type TextValue } from '@floway-dev/protocols/common';
import type {
  GeminiGenerateContentGroundingChunk,
  GeminiGenerateContentGroundingMetadata,
  GeminiGenerateContentPayload,
} from '@floway-dev/protocols/gemini-generate-content';

const abortedHostedToolReturn = (signal: AbortSignal): HostedToolExecutionReturn => ({
  aborted: true,
  ...(signal.reason === undefined ? {} : { reason: signal.reason }),
});

type SettledExecution =
  | { readonly ok: true; readonly value: HostedToolExecutionReturn }
  | { readonly ok: false; readonly error: unknown };

// Starts hosted-tool I/O eagerly on dispatch so parallel server calls run concurrently.
export const settleHostedToolExecution = (
  run: () => Promise<HostedToolExecutionReturn>,
  signal: AbortSignal,
): (() => Promise<HostedToolExecutionReturn>) => {
  if (signal.aborted) {
    const aborted = Promise.resolve(abortedHostedToolReturn(signal));
    return () => aborted;
  }
  const promise: Promise<SettledExecution> = run().then(
    outcome => ({
      ok: true,
      value: signal.aborted && !('aborted' in outcome) ? abortedHostedToolReturn(signal) : outcome,
    }),
    error => (signal.aborted
      ? { ok: true, value: abortedHostedToolReturn(signal) }
      : { ok: false, error }),
  );
  return async () => {
    const settled = await promise;
    if (!settled.ok) throw settled.error;
    return settled.value;
  };
};

interface HostedToolReplayData {
  readonly toolCallArgs: Record<string, unknown>;
  readonly response: Record<string, unknown>;
}

const isHostedToolReplayData = (value: unknown): value is HostedToolReplayData =>
  isJsonObject(value)
  && isJsonObject(value.toolCallArgs)
  && isJsonObject(value.response);

export const buildHostedToolExecutionResult = (args: {
  readonly toolType: string;
  readonly toolCallArgs: Record<string, unknown>;
  readonly response: Record<string, unknown>;
  readonly toolResponse: Record<string, unknown>;
  readonly commitMetadata?: () => void;
}): HostedToolExecutionResult => ({
  response: args.response,
  toolType: args.toolType,
  toolCallArgs: args.toolCallArgs,
  toolResponse: args.toolResponse,
  ...(args.commitMetadata !== undefined ? { commitMetadata: args.commitMetadata } : {}),
  replayData: {
    toolCallArgs: args.toolCallArgs,
    response: args.response,
  } satisfies HostedToolReplayData,
});

export const createHostedToolHistoryExpander = (options: {
  readonly toolTypes: readonly string[];
  readonly invalidReplayMessage: string;
  readonly missingHistoryNotice: string;
}) => (
  invocation: HostedToolHistoryInvocation,
  replay?: { readonly data: unknown },
): HostedToolHistoryExpansion | undefined => {
  if (!options.toolTypes.includes(invocation.toolType)) {
    return undefined;
  }
  if (replay !== undefined) {
    if (!isHostedToolReplayData(replay.data)) {
      throw new TypeError(options.invalidReplayMessage);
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
      notice: options.missingHistoryNotice,
    },
  };
};

export const hasServerToolInvocationHistory = (
  payload: GeminiGenerateContentPayload<TextValue>,
  toolTypes: readonly string[],
): boolean =>
  (payload.contents ?? []).some(content =>
    (content.parts ?? []).some(part =>
      (part.toolCall !== undefined && toolTypes.includes(part.toolCall.toolType))
      || (part.toolResponse !== undefined && toolTypes.includes(part.toolResponse.toolType))));

type WebGroundingChunk = NonNullable<GeminiGenerateContentGroundingChunk['web']>;
type ImageGroundingChunk = NonNullable<GeminiGenerateContentGroundingChunk['image']>;

interface IndexedWebChunk {
  readonly index: number;
  web: WebGroundingChunk;
}

interface IndexedImageChunk {
  readonly index: number;
  image: ImageGroundingChunk;
}

const appendGroundingChunk = (
  chunks: GeminiGenerateContentGroundingChunk[],
  webByUri: Map<string, IndexedWebChunk>,
  imageByUri: Map<string, IndexedImageChunk>,
  chunk: GeminiGenerateContentGroundingChunk,
): void => {
  const web = chunk.web;
  if (web !== undefined && typeof web.uri === 'string' && web.uri.length > 0) {
    const existing = webByUri.get(web.uri);
    if (existing !== undefined) {
      const nextTitle = existing.web.title ?? web.title;
      const nextDomain = existing.web.domain ?? web.domain;
      if (nextTitle !== existing.web.title || nextDomain !== existing.web.domain) {
        const mergedWeb: WebGroundingChunk = {
          uri: web.uri,
          ...(nextTitle !== undefined ? { title: nextTitle } : {}),
          ...(nextDomain !== undefined ? { domain: nextDomain } : {}),
        };
        existing.web = mergedWeb;
        chunks[existing.index] = { web: mergedWeb };
      }
      return;
    }
    webByUri.set(web.uri, { index: chunks.length, web });
    chunks.push(chunk);
    return;
  }

  const image = chunk.image;
  if (image !== undefined && typeof image.imageUri === 'string' && image.imageUri.length > 0) {
    const existing = imageByUri.get(image.imageUri);
    if (existing !== undefined) {
      const nextSourceUri = existing.image.sourceUri ?? image.sourceUri;
      const nextDomain = existing.image.domain ?? image.domain;
      const nextTitle = existing.image.title ?? image.title;
      if (
        nextSourceUri !== existing.image.sourceUri
        || nextDomain !== existing.image.domain
        || nextTitle !== existing.image.title
      ) {
        const mergedImage: ImageGroundingChunk = {
          imageUri: image.imageUri,
          ...(nextSourceUri !== undefined ? { sourceUri: nextSourceUri } : {}),
          ...(nextDomain !== undefined ? { domain: nextDomain } : {}),
          ...(nextTitle !== undefined ? { title: nextTitle } : {}),
        };
        existing.image = mergedImage;
        chunks[existing.index] = { image: mergedImage };
      }
      return;
    }
    imageByUri.set(image.imageUri, { index: chunks.length, image });
    chunks.push(chunk);
    return;
  }

  chunks.push(chunk);
};

// Preserves existing chunk order and indices verbatim so upstream
// `groundingSupports[].groundingChunkIndices` remain valid.
export const mergeGroundingMetadata = (
  existing: GeminiGenerateContentGroundingMetadata | undefined,
  incoming: {
    readonly webSearchQueries?: readonly string[];
    readonly imageSearchQueries?: readonly string[];
    readonly groundingChunks: readonly GeminiGenerateContentGroundingChunk[];
  },
): GeminiGenerateContentGroundingMetadata | undefined => {
  const hasIncomingWebQueries = (incoming.webSearchQueries?.length ?? 0) > 0;
  const hasIncomingImageQueries = (incoming.imageSearchQueries?.length ?? 0) > 0;
  const hasIncomingChunks = incoming.groundingChunks.length > 0;
  if (!hasIncomingWebQueries && !hasIncomingImageQueries && !hasIncomingChunks) return existing;

  const chunks: GeminiGenerateContentGroundingChunk[] = [];
  const webByUri = new Map<string, IndexedWebChunk>();
  const imageByUri = new Map<string, IndexedImageChunk>();
  for (const chunk of existing?.groundingChunks ?? []) {
    const index = chunks.length;
    chunks.push(chunk);
    const web = chunk.web;
    if (web !== undefined && typeof web.uri === 'string' && web.uri.length > 0 && !webByUri.has(web.uri)) {
      webByUri.set(web.uri, { index, web });
    }
    const image = chunk.image;
    if (image !== undefined && typeof image.imageUri === 'string' && image.imageUri.length > 0 && !imageByUri.has(image.imageUri)) {
      imageByUri.set(image.imageUri, { index, image });
    }
  }
  for (const chunk of incoming.groundingChunks) {
    appendGroundingChunk(chunks, webByUri, imageByUri, chunk);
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
