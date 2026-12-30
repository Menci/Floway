import type { StoredOpenAIResponsesItem, StoredOpenAIResponsesSnapshot } from '../types.ts';
import { cloneJsonValue } from '@floway-dev/json-shared';

export const cloneStoredOpenAIResponsesItem = (item: StoredOpenAIResponsesItem): StoredOpenAIResponsesItem => ({
  ...item,
  payload: cloneJsonValue(item.payload),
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
