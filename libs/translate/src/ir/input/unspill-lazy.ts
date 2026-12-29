import type { RestoredAssistantTurn } from '../../composition/reading.ts';
import { dataUrlNeedsUnspill } from '../../shared/data-url.ts';
import type { IRInputClientItem, IRInputMedia, IRInputToolResultItem, IRInputTurn } from './types.ts';
import {
  isLazyText,
  isTextValue,
  unspillLazyFields,
  unspillLazyText,
  type LazyTextBlobStore,
} from '@floway-dev/json-shared';

export interface UnspillIRLazyOptions {
  readonly nonCanonicalDataUrls?: 'all' | 'audio';
  readonly toolResultText?: boolean;
}

const matchesNonCanonicalDataUrl = (parent: Record<string, unknown>, key: string): boolean => {
  const value = parent[key];
  return isTextValue(value)
    && ((parent.source_kind === 'url' && key === 'url') || (parent.source_kind === 'data' && key === 'data'))
    && dataUrlNeedsUnspill(value);
};

const mediaDataUrlNeedsUnspill = (media: IRInputMedia): boolean =>
  (media.source_kind === 'url' && dataUrlNeedsUnspill(media.url))
  || (media.source_kind === 'data' && dataUrlNeedsUnspill(media.data));

const unspillMediaDataUrl = async (
  media: IRInputMedia,
  fileStore: LazyTextBlobStore | undefined,
  blobCache: Map<string, Promise<string>>,
): Promise<IRInputMedia> => {
  if (media.source_kind === 'url' && dataUrlNeedsUnspill(media.url)) {
    return { ...media, url: await unspillLazyText(media.url, fileStore, blobCache) };
  }
  if (media.source_kind === 'data' && dataUrlNeedsUnspill(media.data)) {
    return { ...media, data: await unspillLazyText(media.data, fileStore, blobCache) };
  }
  return media;
};

const itemHasNonCanonicalAudioDataUrl = (item: IRInputClientItem): boolean =>
  (item.type === 'message' && item.role === 'user'
    && item.content.some(part => part.type === 'audio' && mediaDataUrlNeedsUnspill(part.audio)))
  || (item.type === 'tool_result' && !isTextValue(item.output)
    && item.output.some(part => part.type === 'audio' && mediaDataUrlNeedsUnspill(part.audio)));

const unspillItemAudioDataUrls = async (
  item: IRInputClientItem,
  fileStore: LazyTextBlobStore | undefined,
  blobCache: Map<string, Promise<string>>,
): Promise<IRInputClientItem> => {
  if (item.type === 'message' && item.role === 'user') {
    const content = await Promise.all(item.content.map(async part =>
      part.type === 'audio' && mediaDataUrlNeedsUnspill(part.audio)
        ? { ...part, audio: await unspillMediaDataUrl(part.audio, fileStore, blobCache) }
        : part));
    return { ...item, content };
  }
  if (item.type === 'tool_result' && !isTextValue(item.output)) {
    const output = await Promise.all(item.output.map(async part =>
      part.type === 'audio' && mediaDataUrlNeedsUnspill(part.audio)
        ? { ...part, audio: await unspillMediaDataUrl(part.audio, fileStore, blobCache) }
        : part));
    return { ...item, output };
  }
  return item;
};

const unspillToolResultText = async (
  item: IRInputToolResultItem,
  fileStore: LazyTextBlobStore | undefined,
  blobCache: Map<string, Promise<string>>,
): Promise<IRInputToolResultItem> => {
  if (isTextValue(item.output)) {
    return isLazyText(item.output) ? { ...item, output: await unspillLazyText(item.output, fileStore, blobCache) } : item;
  }
  if (!item.output.some(part => part.type === 'text' && isLazyText(part.text))) return item;
  const output = await Promise.all(item.output.map(async part =>
    part.type === 'text' && isLazyText(part.text)
      ? { ...part, text: await unspillLazyText(part.text, fileStore, blobCache) }
      : part));
  return { ...item, output };
};

// Selectively unspills only the IR slots whose target serialization inspects
// decoded bytes (non-canonical `data:` URLs for targets that parse them, and
// Gemini tool-result text that must parse JSON-object outputs consistently).
export const unspillIRLazyTurns = async <Restored>(
  turns: readonly (IRInputTurn | RestoredAssistantTurn<Restored>)[],
  fileStore: LazyTextBlobStore | undefined,
  options: UnspillIRLazyOptions,
): Promise<readonly (IRInputTurn | RestoredAssistantTurn<Restored>)[]> => {
  let current = turns;
  if (options.nonCanonicalDataUrls === 'all') {
    current = await unspillLazyFields(current, fileStore, matchesNonCanonicalDataUrl);
  } else if (
    options.nonCanonicalDataUrls === 'audio'
    && current.some(piece => piece.kind === 'client' && piece.items.some(itemHasNonCanonicalAudioDataUrl))
  ) {
    const blobCache = new Map<string, Promise<string>>();
    current = await Promise.all(current.map(async piece => {
      if (piece.kind !== 'client' || !piece.items.some(itemHasNonCanonicalAudioDataUrl)) return piece;
      const items = await Promise.all(piece.items.map(async item =>
        (itemHasNonCanonicalAudioDataUrl(item) ? await unspillItemAudioDataUrls(item, fileStore, blobCache) : item)));
      return { ...piece, items };
    }));
  }
  if (options.toolResultText && current.some(piece => piece.kind === 'client' && piece.items.some(item => item.type === 'tool_result'))) {
    const blobCache = new Map<string, Promise<string>>();
    current = await Promise.all(current.map(async piece => {
      if (piece.kind !== 'client' || !piece.items.some(item => item.type === 'tool_result')) return piece;
      const items = await Promise.all(piece.items.map(async item =>
        (item.type === 'tool_result' ? await unspillToolResultText(item, fileStore, blobCache) : item)));
      return { ...piece, items };
    }));
  }
  return current;
};
