import { hashOpenAIResponsesJson } from './openai-responses-hash.ts';
import type { StoredOpenAIResponsesItem, StoredOpenAIResponsesSnapshot } from './types.ts';
import type { PolyHashKey } from '@floway-dev/poly-hash';
import { isLazyText, isRawNumber } from '@floway-dev/protocols/common';

// Deep-clones JSON object/array structure while sharing immutable `LazyText`
// and `JSON.rawJSON` leaves by reference (`structuredClone` strips Symbol
// brands and throws `DataCloneError` on `JSON.rawJSON`).
const cloneJsonWithLazyText = <T>(value: T): T => {
  if (value === null || typeof value !== 'object') return value;
  if (isLazyText(value) || isRawNumber(value)) return value;
  if (Array.isArray(value)) return value.map(cloneJsonWithLazyText) as T;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    out[key] = cloneJsonWithLazyText((value as Record<string, unknown>)[key]);
  }
  return out as T;
};

export const cloneStoredOpenAIResponsesItem = (item: StoredOpenAIResponsesItem): StoredOpenAIResponsesItem => ({
  ...item,
  payload: cloneJsonWithLazyText(item.payload),
});

export const cloneStoredOpenAIResponsesSnapshot = (snapshot: StoredOpenAIResponsesSnapshot): StoredOpenAIResponsesSnapshot => ({
  ...snapshot,
  itemIds: [...snapshot.itemIds],
});

export const scopedOpenAIResponsesKey = (apiKeyId: string, id: string): string => `${apiKeyId}\0${id}`;

export const compareOpenAIResponsesItemsByFreshness = (
  a: Pick<StoredOpenAIResponsesItem, 'id' | 'refreshedAt'>,
  b: Pick<StoredOpenAIResponsesItem, 'id' | 'refreshedAt'>,
): number =>
  b.refreshedAt - a.refreshedAt || a.id.localeCompare(b.id);

export const assertSameStoredOpenAIResponsesItem = (
  expected: StoredOpenAIResponsesItem,
  actual: StoredOpenAIResponsesItem,
  polyHashKey: PolyHashKey,
): void => {
  if (
    expected.id !== actual.id
    || expected.apiKeyId !== actual.apiKeyId
    || expected.itemHash !== actual.itemHash
    || hashOpenAIResponsesJson(expected.payload, polyHashKey) !== hashOpenAIResponsesJson(actual.payload, polyHashKey)
  ) {
    throw new Error(`OpenAI Responses item id collision: ${expected.id}`);
  }
};
