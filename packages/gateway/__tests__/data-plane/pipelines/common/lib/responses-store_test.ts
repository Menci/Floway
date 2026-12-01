import { expect, test } from 'vitest';

import {
  LayeredOpenAIResponsesStatefulStore,
  MemoryOpenAIResponsesStatefulBacking,
} from '../../../../../src/data-plane/pipelines/common/lib/responses-store.ts';
import type { StoredOpenAIResponsesItem, StoredOpenAIResponsesSnapshot } from '../../../../../src/repo/types.ts';

const item = (id: string, refreshedAt = 86_400_000): StoredOpenAIResponsesItem => ({
  id,
  apiKeyId: 'key_ws',
  payload: { item: { id, type: 'message', role: 'user', content: [{ type: 'input_text', text: id }] } },
  itemHash: `hash_${id}`,
  refreshedAt,
});

const snapshot = (id: string, itemIds: readonly string[], refreshedAt = 86_400_000): StoredOpenAIResponsesSnapshot => ({
  id,
  apiKeyId: 'key_ws',
  itemIds: [...itemIds],
  refreshedAt,
});

test('MemoryOpenAIResponsesStatefulBacking bounds snapshots and items with LRU eviction and keeps retained snapshots intact', async () => {
  const backing = new MemoryOpenAIResponsesStatefulBacking({ maxSnapshots: 2, maxItems: 3 });

  await backing.insertItems([item('i1'), item('i2')]);
  await backing.insertSnapshot(snapshot('resp_1', ['i1', 'i2']));

  await backing.insertItems([item('i3')]);
  await backing.insertSnapshot(snapshot('resp_2', ['i2', 'i3']));

  // Touch resp_1 so resp_2 and its exclusive item i3 become least-recently-used.
  expect(await backing.lookupSnapshot('key_ws', 'resp_1')).not.toBeNull();

  // Inserting i4 + resp_3 evicts resp_2 / i3 while preserving shared i2 and newly inserted i4.
  await backing.insertItems([item('i4')]);
  await backing.insertSnapshot(snapshot('resp_3', ['i4']));

  expect(await backing.lookupSnapshot('key_ws', 'resp_2')).toBeNull();
  expect(await backing.lookupSnapshot('key_ws', 'resp_1')).not.toBeNull();
  expect(await backing.lookupSnapshot('key_ws', 'resp_3')).not.toBeNull();

  const remaining = await backing.lookupItems({ apiKeyId: 'key_ws', ids: ['i1', 'i2', 'i3', 'i4'], itemHashes: [] });
  expect(remaining.map(row => row.id).sort()).toEqual(['i1', 'i2', 'i4']);
});

test('MemoryOpenAIResponsesStatefulBacking preserves active multi-output turn items ahead of older committed snapshots', async () => {
  const backing = new MemoryOpenAIResponsesStatefulBacking({ maxSnapshots: 5, maxItems: 3 });

  const turn1 = new LayeredOpenAIResponsesStatefulStore({ apiKeyId: 'key_ws', reads: [backing], writes: [backing] });
  await turn1.persistOutputItem(item('a1'));
  await turn1.persistOutputItem(item('a2'));
  await turn1.commitSnapshot('resp_1', 'replace', ['a1', 'a2']);

  // Turn 2 persists two items separately before committing resp_2; b1 must survive when b2 pushes count over maxItems.
  const turn2 = new LayeredOpenAIResponsesStatefulStore({ apiKeyId: 'key_ws', reads: [backing], writes: [backing] });
  await turn2.persistOutputItem(item('b1'));
  await turn2.persistOutputItem(item('b2'));
  await turn2.commitSnapshot('resp_2', 'replace', ['b1', 'b2']);

  expect(await backing.lookupSnapshot('key_ws', 'resp_1')).toBeNull();
  expect(await backing.lookupSnapshot('key_ws', 'resp_2')).toMatchObject({ id: 'resp_2', itemIds: ['b1', 'b2'] });

  const turn3 = new LayeredOpenAIResponsesStatefulStore({ apiKeyId: 'key_ws', reads: [backing], writes: [backing] });
  expect(await turn3.loadSnapshot('resp_2')).toMatchObject({ id: 'resp_2', itemIds: ['b1', 'b2'] });
});

test('MemoryOpenAIResponsesStatefulBacking never stores a dangling snapshot when a single batch exceeds maxItems', async () => {
  const backing = new MemoryOpenAIResponsesStatefulBacking({ maxSnapshots: 5, maxItems: 2 });

  await backing.insertItems([item('x1'), item('x2'), item('x3')]);
  await backing.insertSnapshot(snapshot('resp_big', ['x1', 'x2', 'x3']));

  expect(await backing.lookupSnapshot('key_ws', 'resp_big')).toBeNull();
  const remaining = await backing.lookupItems({ apiKeyId: 'key_ws', ids: ['x1', 'x2', 'x3'], itemHashes: [] });
  expect(remaining.map(row => row.id).sort()).toEqual(['x2', 'x3']);
});
