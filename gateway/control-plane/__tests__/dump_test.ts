import { test, vi } from 'vitest';

import { requestApp, setupAppTest } from './test-utils/app.ts';
import type { DumpMetadata, DumpWriteRecord } from '@floway-dev/gateway-contracts';
import { initDumpBroker, initDumpStore } from '@floway-dev/gateway-dump';
import type { DumpStore } from '@floway-dev/gateway-dump';
import { fakeMeta as baseFakeMeta, fakeRecord as baseFakeRecord, installDumpStubs } from '@floway-dev/gateway-dump/testing';
import { assertEquals, assertExists } from '@floway-dev/test-utils';

const fakeMeta = (id: string, completedAt: number): DumpMetadata =>
  baseFakeMeta({ id, completedAt, startedAt: completedAt - 1 });

const fakeRecord = (id: string, completedAt: number): DumpWriteRecord =>
  baseFakeRecord({ id, completedAt, startedAt: completedAt - 1 });

test('GET /api/dump/keys/:keyId/records 404s when the key has no retention', async () => {
  const { apiKey } = await setupAppTest();
  installDumpStubs(initDumpStore, initDumpBroker);

  const response = await requestApp(`/api/dump/keys/${apiKey.id}/records`, {
    headers: { 'x-api-key': apiKey.key },
  });
  assertEquals(response.status, 404);
});

test('GET /api/dump/keys/:keyId/records defaults an absent limit and coerces a supplied one', async () => {
  const { repo, apiKey } = await setupAppTest();
  await repo.apiKeys.save({ ...apiKey, dumpRetentionSeconds: 3600 });
  const { store } = installDumpStubs(initDumpStore, initDumpBroker);
  const list = vi.fn(store.list);
  initDumpStore({ ...store, list });

  const path = `/api/dump/keys/${apiKey.id}/records`;
  const request = { headers: { 'x-api-key': apiKey.key } };
  assertEquals((await requestApp(path, request)).status, 200);
  assertEquals((await requestApp(`${path}?limit=2`, request)).status, 200);
  assertEquals(list.mock.calls.map(([, options]) => options.limit), [100, 2]);
});

// Read N SSE frames (`\n\n` delimited) off the response body. A deterministic
// barrier — no timeout — that returns as soon as the requested count lands.
const readFrames = async (response: Response, count: number): Promise<string[]> => {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const collected: string[] = [];
  let buffer = '';
  while (collected.length < count) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    while (buffer.includes('\n\n')) {
      const idx = buffer.indexOf('\n\n');
      collected.push(buffer.slice(0, idx));
      buffer = buffer.slice(idx + 2);
      if (collected.length >= count) break;
    }
  }
  void reader.cancel();
  return collected;
};

const parseSseFrame = (frame: string): { event: string; data: unknown } => {
  let event = 'message';
  let data = '';
  for (const line of frame.split('\n')) {
    if (line.startsWith('event: ')) event = line.slice(7);
    else if (line.startsWith('data: ')) data = line.slice(6);
  }
  return { event, data: JSON.parse(data) };
};

test('GET /api/dump/keys/:keyId/stream emits event: error when broker throws mid-stream', async () => {
  const { repo, apiKey } = await setupAppTest();
  await repo.apiKeys.save({ ...apiKey, dumpRetentionSeconds: 3600 });
  const stubs = installDumpStubs(initDumpStore, initDumpBroker);
  initDumpBroker({
    ...stubs.broker,
    subscribe(_keyId, _signal) {
      return (async function*() {
        throw new Error('broker exploded');
      })();
    },
  });

  const response = await requestApp(`/api/dump/keys/${apiKey.id}/stream`, {
    headers: { 'x-api-key': apiKey.key },
  });
  assertEquals(response.status, 200);

  const frames = await readFrames(response, 2);
  assertExists(frames.find(frame => frame.includes('event: error') && frame.includes('broker exploded')));
});

test('GET /api/dump/keys/:keyId/stream delivers a frame appended between snapshot SELECT and subscribe arm', async () => {
  // A record published during the snapshot read must surface as an `appended`
  // frame after the snapshot frame — proving the subscribe was already armed
  // when the publish landed (so the buffered-subscribe path delivered it
  // rather than the snapshot picking it up post-hoc).
  const { repo, apiKey } = await setupAppTest();
  await repo.apiKeys.save({ ...apiKey, dumpRetentionSeconds: 3600 });
  const stubs = installDumpStubs(initDumpStore, initDumpBroker);
  // Hold the snapshot read on a gate so the publish lands in the window
  // between subscribe-arm and snapshot-return; release the gate only after
  // the publish completes. Also wrap subscribe so the test can wait for the
  // handler to arm before publishing — without that, a publish run before
  // subscribe is registered goes nowhere.
  let releaseSnapshot: (() => void) | null = null;
  const snapshotGate = new Promise<void>(resolve => { releaseSnapshot = resolve; });
  let onSubscribed: (() => void) | null = null;
  const subscribedSignal = new Promise<void>(resolve => { onSubscribed = resolve; });
  const slowStore: DumpStore = {
    ...stubs.store,
    list: async (keyId, opts) => {
      await snapshotGate;
      return await stubs.store.list(keyId, opts);
    },
  };
  initDumpStore(slowStore);
  initDumpBroker({
    ...stubs.broker,
    subscribe: (keyId, signal) => {
      const iter = stubs.broker.subscribe(keyId, signal);
      onSubscribed!();
      return iter;
    },
  });
  stubs.seed(apiKey.id, fakeRecord('01HZZ0000000000000000000A1', 1000));

  const responsePromise = requestApp(`/api/dump/keys/${apiKey.id}/stream`, {
    headers: { 'x-api-key': apiKey.key },
  });
  await subscribedSignal;
  await stubs.broker.publish(apiKey.id, fakeMeta('01HZZ0000000000000000000A2', 2000));
  releaseSnapshot!();

  const response = await responsePromise;
  const frames = await readFrames(response, 2);
  const snapshot = frames.find(f => f.includes('event: snapshot'));
  const appended = frames.find(f => f.includes('event: appended'));
  assertExists(snapshot);
  assertExists(appended);
  // The published id is not in the snapshot — proves the snapshot SELECT ran
  // before the publish landed in the store.
  const snapshotIds = (parseSseFrame(snapshot).data as { records: { id: string }[] }).records.map(r => r.id);
  assertEquals(snapshotIds.includes('01HZZ0000000000000000000A2'), false);
  // The published id arrived as an appended frame — proves the subscribe
  // was armed before the publish, so the buffered-subscribe path delivered
  // it.
  assertEquals((parseSseFrame(appended).data as { id: string }).id, '01HZZ0000000000000000000A2');
});

test('GET /api/dump/keys/:keyId/records/:recordId streams the stored record as JSON', async () => {
  const { repo, apiKey } = await setupAppTest();
  await repo.apiKeys.save({ ...apiKey, dumpRetentionSeconds: 3600 });
  const stubs = installDumpStubs(initDumpStore, initDumpBroker);
  stubs.seed(apiKey.id, fakeRecord('01HZZ0000000000000000000A1', 1000));
  const request = { headers: { 'x-api-key': apiKey.key } };

  const found = await requestApp(`/api/dump/keys/${apiKey.id}/records/01HZZ0000000000000000000A1`, request);
  assertEquals(found.status, 200);
  assertEquals(found.headers.get('content-type'), 'application/json');
  assertEquals((await found.json() as { meta: { id: string } }).meta.id, '01HZZ0000000000000000000A1');

  const missing = await requestApp(`/api/dump/keys/${apiKey.id}/records/unknown`, request);
  assertEquals(missing.status, 404);
});

test('HEAD /api/dump/keys/:keyId/records/:recordId cancels the wire stream before discarding the body', async () => {
  const { repo, apiKey } = await setupAppTest();
  await repo.apiKeys.save({ ...apiKey, dumpRetentionSeconds: 3600 });
  const stubs = installDumpStubs(initDumpStore, initDumpBroker);
  let cancelled = false;
  initDumpStore({
    ...stubs.store,
    openWireStream: async () => new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new TextEncoder().encode('{}'));
      },
      cancel() {
        cancelled = true;
      },
    }),
  });

  const response = await requestApp(`/api/dump/keys/${apiKey.id}/records/01HZZ0000000000000000000A1`, {
    method: 'HEAD',
    headers: { 'x-api-key': apiKey.key },
  });
  assertEquals(response.status, 200);
  assertEquals(response.body, null);
  assertEquals(cancelled, true);
});

test('HEAD /api/dump/keys/:keyId/stream cancels the SSE body and aborts the broker subscription', async () => {
  const { repo, apiKey } = await setupAppTest();
  await repo.apiKeys.save({ ...apiKey, dumpRetentionSeconds: 3600 });
  const stubs = installDumpStubs(initDumpStore, initDumpBroker);
  let subscriptionAborted = false;
  initDumpBroker({
    ...stubs.broker,
    subscribe(keyId, signal) {
      signal.addEventListener('abort', () => { subscriptionAborted = true; }, { once: true });
      return stubs.broker.subscribe(keyId, signal);
    },
  });

  const response = await requestApp(`/api/dump/keys/${apiKey.id}/stream`, {
    method: 'HEAD',
    headers: { 'x-api-key': apiKey.key },
  });
  assertEquals(response.status, 200);
  assertEquals(response.body, null);
  assertEquals(subscriptionAborted, true);
});

test('GET /api/dump/keys/:keyId/stream?failures=true forwards live clientDisconnected 2xx records', async () => {
  const { repo, apiKey } = await setupAppTest();
  await repo.apiKeys.save({ ...apiKey, dumpRetentionSeconds: 3600 });
  const stubs = installDumpStubs(initDumpStore, initDumpBroker);
  let onSubscribed: () => void;
  const subscribedSignal = new Promise<void>(resolve => { onSubscribed = resolve; });
  initDumpBroker({
    ...stubs.broker,
    subscribe: (keyId, signal) => {
      const iter = stubs.broker.subscribe(keyId, signal);
      onSubscribed!();
      return iter;
    },
  });

  const responsePromise = requestApp(`/api/dump/keys/${apiKey.id}/stream?failures=true`, {
    headers: { 'x-api-key': apiKey.key },
  });
  await subscribedSignal;
  await stubs.broker.publish(apiKey.id, fakeMeta('01HZZ0000000000000000000A1', 1000));
  await stubs.broker.publish(apiKey.id, { ...fakeMeta('01HZZ0000000000000000000A2', 2000), clientDisconnected: true });

  const response = await responsePromise;
  const frames = await readFrames(response, 2);
  const appended = frames.find(f => f.includes('event: appended'));
  assertExists(appended);
  assertEquals((parseSseFrame(appended).data as { id: string }).id, '01HZZ0000000000000000000A2');
});
