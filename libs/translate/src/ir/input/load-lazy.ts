import type {
  IRInputClientItem,
  IRInputDocument,
  IRInputDocumentContentPart,
  IRInputMedia,
  IRInputToolResultContentPart,
  IRInputTurn,
  IRInputUserContentPart,
} from './types.ts';
import type { RestoredAssistantTurn } from '../../composition/reading.ts';
import { needsLazyDataURLLoad } from '../../shared/data-url.ts';
import {
  isLazyText,
  isTextValue,
  loadLazyText,
  type LazyText,
  type LazyTextBlobStore,
} from '@floway-dev/protocols/common';

export interface LoadIRLazyOptions {
  readonly nonCanonicalDataUrls?: boolean;
  readonly toolResultText?: boolean;
}

const mediaNeedsLoad = (media: IRInputMedia): boolean =>
  (media.source_kind === 'url' && needsLazyDataURLLoad(media.url))
  || (media.source_kind === 'data' && needsLazyDataURLLoad(media.data));

const documentNeedsLoad = (document: IRInputDocument): boolean => {
  const { source } = document;
  if (source.source_kind === 'media') return mediaNeedsLoad(source.media);
  if (source.source_kind === 'content') {
    return source.content.some(part => part.type === 'image' && mediaNeedsLoad(part.image));
  }
  return false;
};

const userPartNeedsLoad = (part: IRInputUserContentPart): boolean => {
  switch (part.type) {
  case 'image': return mediaNeedsLoad(part.image);
  case 'file': return mediaNeedsLoad(part.file);
  case 'document': return documentNeedsLoad(part.document);
  default: return false;
  }
};

const toolResultPartNeedsLoad = (
  part: IRInputToolResultContentPart,
  options: LoadIRLazyOptions,
): boolean => {
  if (part.type === 'text') return options.toolResultText === true && isLazyText(part.text);
  if (options.nonCanonicalDataUrls !== true) return false;
  if (part.type === 'image') return mediaNeedsLoad(part.image);
  if (part.type === 'file') return mediaNeedsLoad(part.file);
  return documentNeedsLoad(part.document);
};

const clientItemNeedsLoad = (
  item: IRInputClientItem,
  options: LoadIRLazyOptions,
): boolean => {
  if (item.type === 'message' && item.role === 'user') {
    return options.nonCanonicalDataUrls === true && item.content.some(userPartNeedsLoad);
  }
  if (item.type === 'tool_result') {
    if (isTextValue(item.output)) {
      return options.toolResultText === true && isLazyText(item.output);
    }
    return item.output.some(part => toolResultPartNeedsLoad(part, options));
  }
  return false;
};

const requireFileStore = (fileStore: LazyTextBlobStore | undefined, reason: string): LazyTextBlobStore => {
  if (fileStore === undefined) {
    throw new Error(`Cannot load ${reason} without a fileStore`);
  }
  return fileStore;
};

const loadMedia = async (
  media: IRInputMedia,
  fileStore: LazyTextBlobStore | undefined,
  blobCache: Map<string, Promise<string>>,
): Promise<IRInputMedia> => {
  if (media.source_kind === 'url' && needsLazyDataURLLoad(media.url)) {
    const store = requireFileStore(fileStore, 'non-canonical LazyText data URL');
    return { ...media, url: await loadLazyText(media.url, store, blobCache) };
  }
  if (media.source_kind === 'data' && needsLazyDataURLLoad(media.data)) {
    const store = requireFileStore(fileStore, 'non-canonical LazyText data URL');
    return { ...media, data: await loadLazyText(media.data, store, blobCache) };
  }
  return media;
};

const loadDocument = async (
  document: IRInputDocument,
  fileStore: LazyTextBlobStore | undefined,
  blobCache: Map<string, Promise<string>>,
): Promise<IRInputDocument> => {
  if (!documentNeedsLoad(document)) return document;
  const { source } = document;
  if (source.source_kind === 'media') {
    return { ...document, source: { ...source, media: await loadMedia(source.media, fileStore, blobCache) } };
  }
  if (source.source_kind === 'content') {
    const content: IRInputDocumentContentPart[] = await Promise.all(source.content.map(async part =>
      part.type === 'image' && mediaNeedsLoad(part.image)
        ? { ...part, image: await loadMedia(part.image, fileStore, blobCache) }
        : part));
    return { ...document, source: { ...source, content } };
  }
  return document;
};

const loadUserPart = async (
  part: IRInputUserContentPart,
  fileStore: LazyTextBlobStore | undefined,
  blobCache: Map<string, Promise<string>>,
): Promise<IRInputUserContentPart> => {
  if (!userPartNeedsLoad(part)) return part;
  if (part.type === 'image') return { ...part, image: await loadMedia(part.image, fileStore, blobCache) };
  if (part.type === 'file') return { ...part, file: await loadMedia(part.file, fileStore, blobCache) };
  if (part.type === 'document') return { ...part, document: await loadDocument(part.document, fileStore, blobCache) };
  return part;
};

const loadToolText = async (
  text: LazyText,
  fileStore: LazyTextBlobStore | undefined,
  blobCache: Map<string, Promise<string>>,
): Promise<string> => {
  const store = requireFileStore(fileStore, 'LazyText Gemini tool result');
  return await loadLazyText(text, store, blobCache);
};

const loadToolResultPart = async (
  part: IRInputToolResultContentPart,
  options: LoadIRLazyOptions,
  fileStore: LazyTextBlobStore | undefined,
  blobCache: Map<string, Promise<string>>,
): Promise<IRInputToolResultContentPart> => {
  if (!toolResultPartNeedsLoad(part, options)) return part;
  if (part.type === 'text') {
    return { ...part, text: await loadToolText(part.text as LazyText, fileStore, blobCache) };
  }
  if (part.type === 'image') return { ...part, image: await loadMedia(part.image, fileStore, blobCache) };
  if (part.type === 'file') return { ...part, file: await loadMedia(part.file, fileStore, blobCache) };
  return { ...part, document: await loadDocument(part.document, fileStore, blobCache) };
};

const loadClientItem = async (
  item: IRInputClientItem,
  options: LoadIRLazyOptions,
  fileStore: LazyTextBlobStore | undefined,
  blobCache: Map<string, Promise<string>>,
): Promise<IRInputClientItem> => {
  if (!clientItemNeedsLoad(item, options)) return item;
  if (item.type === 'message' && item.role === 'user') {
    const content = await Promise.all(item.content.map(part => loadUserPart(part, fileStore, blobCache)));
    return { ...item, content };
  }
  if (item.type === 'tool_result') {
    if (isTextValue(item.output)) {
      return { ...item, output: await loadToolText(item.output as LazyText, fileStore, blobCache) };
    }
    const output = await Promise.all(item.output.map(part => loadToolResultPart(part, options, fileStore, blobCache)));
    return { ...item, output };
  }
  return item;
};

// Selectively loads only the IR slots whose target serialization inspects
// decoded bytes (non-canonical `data:` URLs for targets that parse them, and
// Gemini tool-result text that must parse JSON-object outputs consistently).
export const loadIRLazyTurns = async <Restored>(
  turns: readonly (IRInputTurn | RestoredAssistantTurn<Restored>)[],
  fileStore: LazyTextBlobStore | undefined,
  options: LoadIRLazyOptions,
): Promise<readonly (IRInputTurn | RestoredAssistantTurn<Restored>)[]> => {
  const needsWork = turns.some(piece =>
    piece.kind === 'client' && piece.items.some(item => clientItemNeedsLoad(item, options)));
  if (!needsWork) return turns;

  const blobCache = new Map<string, Promise<string>>();
  return await Promise.all(turns.map(async piece => {
    if (piece.kind !== 'client' || !piece.items.some(item => clientItemNeedsLoad(item, options))) {
      return piece;
    }
    const items = await Promise.all(piece.items.map(item => loadClientItem(item, options, fileStore, blobCache)));
    return { ...piece, items };
  }));
};
