import type { RestoredAssistantTurn } from '../../composition/reading.ts';
import { dataUrlNeedsUnspill } from '../../shared/data-url.ts';
import type { IRInputToolResultItem, IRInputTurn } from './types.ts';
import {
  isLazyText,
  isTextValue,
  unspillLazyFields,
  unspillLazyText,
  type LazyTextBlobStore,
} from '@floway-dev/protocols/common';

export interface UnspillIRLazyOptions {
  readonly nonCanonicalDataUrls?: boolean;
  readonly toolResultText?: boolean;
}

const matchesNonCanonicalDataUrl = (parent: Record<string, unknown>, key: string): boolean => {
  const value = parent[key];
  return isTextValue(value)
    && ((parent.source_kind === 'url' && key === 'url') || (parent.source_kind === 'data' && key === 'data'))
    && dataUrlNeedsUnspill(value);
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
  if (options.nonCanonicalDataUrls) {
    current = await unspillLazyFields(current, fileStore, matchesNonCanonicalDataUrl);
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
