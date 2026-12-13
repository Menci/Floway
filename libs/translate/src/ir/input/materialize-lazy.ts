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
import { needsLazyDataURLMaterialization } from '../../shared/data-url.ts';
import {
  isLazyText,
  isTextValue,
  materializeLazyText,
  type LazyText,
  type LazyTextBlobStore,
} from '@floway-dev/protocols/common';

export interface MaterializeIRLazyOptions {
  readonly nonCanonicalDataUrls?: boolean;
  readonly toolResultText?: boolean;
}

const mediaNeedsMaterialization = (media: IRInputMedia): boolean =>
  (media.source_kind === 'url' && needsLazyDataURLMaterialization(media.url))
  || (media.source_kind === 'data' && needsLazyDataURLMaterialization(media.data));

const documentNeedsMaterialization = (document: IRInputDocument): boolean => {
  const { source } = document;
  if (source.source_kind === 'media') return mediaNeedsMaterialization(source.media);
  if (source.source_kind === 'content') {
    return source.content.some(part => part.type === 'image' && mediaNeedsMaterialization(part.image));
  }
  return false;
};

const userPartNeedsMaterialization = (part: IRInputUserContentPart): boolean => {
  switch (part.type) {
  case 'image': return mediaNeedsMaterialization(part.image);
  case 'file': return mediaNeedsMaterialization(part.file);
  case 'document': return documentNeedsMaterialization(part.document);
  default: return false;
  }
};

const toolResultPartNeedsMaterialization = (
  part: IRInputToolResultContentPart,
  options: MaterializeIRLazyOptions,
): boolean => {
  if (part.type === 'text') return options.toolResultText === true && isLazyText(part.text);
  if (options.nonCanonicalDataUrls !== true) return false;
  if (part.type === 'image') return mediaNeedsMaterialization(part.image);
  if (part.type === 'file') return mediaNeedsMaterialization(part.file);
  return documentNeedsMaterialization(part.document);
};

const clientItemNeedsMaterialization = (
  item: IRInputClientItem,
  options: MaterializeIRLazyOptions,
): boolean => {
  if (item.type === 'message' && item.role === 'user') {
    return options.nonCanonicalDataUrls === true && item.content.some(userPartNeedsMaterialization);
  }
  if (item.type === 'tool_result') {
    if (isTextValue(item.output)) {
      return options.toolResultText === true && isLazyText(item.output);
    }
    return item.output.some(part => toolResultPartNeedsMaterialization(part, options));
  }
  return false;
};

const requireFileStore = (fileStore: LazyTextBlobStore | undefined, reason: string): LazyTextBlobStore => {
  if (fileStore === undefined) {
    throw new Error(`Cannot materialize ${reason} without a fileStore`);
  }
  return fileStore;
};

const materializeMedia = async (
  media: IRInputMedia,
  fileStore: LazyTextBlobStore | undefined,
  blobCache: Map<string, Promise<string>>,
): Promise<IRInputMedia> => {
  if (media.source_kind === 'url' && needsLazyDataURLMaterialization(media.url)) {
    const store = requireFileStore(fileStore, 'non-canonical LazyText data URL');
    return { ...media, url: await materializeLazyText(media.url, store, blobCache) };
  }
  if (media.source_kind === 'data' && needsLazyDataURLMaterialization(media.data)) {
    const store = requireFileStore(fileStore, 'non-canonical LazyText data URL');
    return { ...media, data: await materializeLazyText(media.data, store, blobCache) };
  }
  return media;
};

const materializeDocument = async (
  document: IRInputDocument,
  fileStore: LazyTextBlobStore | undefined,
  blobCache: Map<string, Promise<string>>,
): Promise<IRInputDocument> => {
  if (!documentNeedsMaterialization(document)) return document;
  const { source } = document;
  if (source.source_kind === 'media') {
    return { ...document, source: { ...source, media: await materializeMedia(source.media, fileStore, blobCache) } };
  }
  if (source.source_kind === 'content') {
    const content: IRInputDocumentContentPart[] = await Promise.all(source.content.map(async part =>
      part.type === 'image' && mediaNeedsMaterialization(part.image)
        ? { ...part, image: await materializeMedia(part.image, fileStore, blobCache) }
        : part));
    return { ...document, source: { ...source, content } };
  }
  return document;
};

const materializeUserPart = async (
  part: IRInputUserContentPart,
  fileStore: LazyTextBlobStore | undefined,
  blobCache: Map<string, Promise<string>>,
): Promise<IRInputUserContentPart> => {
  if (!userPartNeedsMaterialization(part)) return part;
  if (part.type === 'image') return { ...part, image: await materializeMedia(part.image, fileStore, blobCache) };
  if (part.type === 'file') return { ...part, file: await materializeMedia(part.file, fileStore, blobCache) };
  if (part.type === 'document') return { ...part, document: await materializeDocument(part.document, fileStore, blobCache) };
  return part;
};

const materializeToolText = async (
  text: LazyText,
  fileStore: LazyTextBlobStore | undefined,
  blobCache: Map<string, Promise<string>>,
): Promise<string> => {
  const store = requireFileStore(fileStore, 'LazyText Gemini tool result');
  return await materializeLazyText(text, store, blobCache);
};

const materializeToolResultPart = async (
  part: IRInputToolResultContentPart,
  options: MaterializeIRLazyOptions,
  fileStore: LazyTextBlobStore | undefined,
  blobCache: Map<string, Promise<string>>,
): Promise<IRInputToolResultContentPart> => {
  if (!toolResultPartNeedsMaterialization(part, options)) return part;
  if (part.type === 'text') {
    return { ...part, text: await materializeToolText(part.text as LazyText, fileStore, blobCache) };
  }
  if (part.type === 'image') return { ...part, image: await materializeMedia(part.image, fileStore, blobCache) };
  if (part.type === 'file') return { ...part, file: await materializeMedia(part.file, fileStore, blobCache) };
  return { ...part, document: await materializeDocument(part.document, fileStore, blobCache) };
};

const materializeClientItem = async (
  item: IRInputClientItem,
  options: MaterializeIRLazyOptions,
  fileStore: LazyTextBlobStore | undefined,
  blobCache: Map<string, Promise<string>>,
): Promise<IRInputClientItem> => {
  if (!clientItemNeedsMaterialization(item, options)) return item;
  if (item.type === 'message' && item.role === 'user') {
    const content = await Promise.all(item.content.map(part => materializeUserPart(part, fileStore, blobCache)));
    return { ...item, content };
  }
  if (item.type === 'tool_result') {
    if (isTextValue(item.output)) {
      return { ...item, output: await materializeToolText(item.output as LazyText, fileStore, blobCache) };
    }
    const output = await Promise.all(item.output.map(part => materializeToolResultPart(part, options, fileStore, blobCache)));
    return { ...item, output };
  }
  return item;
};

// Selectively materializes only the IR slots whose target serialization inspects
// decoded bytes (non-canonical `data:` URLs for targets that parse them, and
// Gemini tool-result text that must parse JSON-object outputs consistently).
export const materializeIRLazyTurns = async <Restored>(
  turns: readonly (IRInputTurn | RestoredAssistantTurn<Restored>)[],
  fileStore: LazyTextBlobStore | undefined,
  options: MaterializeIRLazyOptions,
): Promise<readonly (IRInputTurn | RestoredAssistantTurn<Restored>)[]> => {
  const needsWork = turns.some(piece =>
    piece.kind === 'client' && piece.items.some(item => clientItemNeedsMaterialization(item, options)));
  if (!needsWork) return turns;

  const blobCache = new Map<string, Promise<string>>();
  return await Promise.all(turns.map(async piece => {
    if (piece.kind !== 'client' || !piece.items.some(item => clientItemNeedsMaterialization(item, options))) {
      return piece;
    }
    const items = await Promise.all(piece.items.map(item => materializeClientItem(item, options, fileStore, blobCache)));
    return { ...piece, items };
  }));
};
