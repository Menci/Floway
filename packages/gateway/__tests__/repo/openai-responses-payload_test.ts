import { expect, test } from 'vitest';

import {
  parseStoredOpenAIResponsesPayload,
  prepareStoredOpenAIResponsesPayload,
  writePreparedStoredOpenAIResponsesPayload,
} from '../../src/repo/openai-responses-payload.ts';
import { initFileStore } from '@floway-dev/platform';
import { MemoryFileStore } from '@floway-dev/test-utils';

const payload = (content: string) => ({
  item: { type: 'message', id: 'msg_payload', role: 'assistant', content },
});

const largeContent = (): string => Array.from({ length: 4_096 }, () => crypto.randomUUID()).join('');

test('reads a fixed inline OpenAI Responses payload in the persisted format', async () => {
  initFileStore(new MemoryFileStore());
  const expected = {
    item: { type: 'message', id: 'msg_persisted', role: 'assistant', content: 'persisted' },
  };
  const descriptor = JSON.stringify({
    version: 1,
    storage: 'inline',
    encoding: 'gzip',
    payload: 'H4sIAAAAAAAAE0XKOwrAMAwE0btsrRPoMsHEizHEHyw1wfjuQVXKGd5GdTbohr+TUDSapUIIao60ck0uq+bMEKzxhEoWJ3WH4B7d2R2KH57zAX61IIJZAAAA',
  });
  await expect(parseStoredOpenAIResponsesPayload('msg_persisted', descriptor, null)).resolves.toEqual(expected);
});

test('large OpenAI Responses payloads use an external file whose key is not embedded in payload JSON', async () => {
  const files = new MemoryFileStore();
  initFileStore(files);
  const expected = payload(largeContent());
  const prepared = await prepareStoredOpenAIResponsesPayload('msg_payload', 'key-a', expected);
  if (prepared.file === null) throw new Error('expected payload to spill');

  expect(prepared.payloadJson).not.toContain(prepared.file.key);
  await writePreparedStoredOpenAIResponsesPayload(prepared);
  await expect(parseStoredOpenAIResponsesPayload('msg_payload', prepared.payloadJson, prepared.file.key)).resolves.toEqual(expected);
  await expect(parseStoredOpenAIResponsesPayload('msg_payload', prepared.payloadJson, null))
    .rejects.toThrow();
});

test('spilled payload reads verify file integrity', async () => {
  const files = new MemoryFileStore();
  initFileStore(files);
  const prepared = await prepareStoredOpenAIResponsesPayload(
    'msg_payload',
    'key-a',
    payload(largeContent()),
  );
  if (prepared.file === null) throw new Error('expected payload to spill');

  await files.put(prepared.file.key, new Uint8Array([1, 2, 3]));
  await expect(parseStoredOpenAIResponsesPayload('msg_payload', prepared.payloadJson, prepared.file.key))
    .rejects.toThrow();
});

test('explicit per-request fileStore isolates spilled payload reads and writes from global singleton', async () => {
  const globalFiles = new MemoryFileStore();
  const requestFiles = new MemoryFileStore();
  initFileStore(globalFiles);

  const original = payload(largeContent());
  const prepared = await prepareStoredOpenAIResponsesPayload('msg_isolated', 'key-a', original);
  if (prepared.file === null) throw new Error('expected payload to spill');

  await writePreparedStoredOpenAIResponsesPayload(prepared, requestFiles);
  expect(await globalFiles.get(prepared.file.key)).toBeNull();
  expect(await requestFiles.get(prepared.file.key)).not.toBeNull();

  const restored = await parseStoredOpenAIResponsesPayload(
    'msg_isolated',
    prepared.payloadJson,
    prepared.file.key,
    requestFiles,
  );
  expect(restored).toEqual(original);
});
