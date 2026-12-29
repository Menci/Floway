import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  ConnectionInboundPackPool,
  InboundJsonOffloadSession,
  WEBSOCKET_INBOUND_JSON_PACK_MAX_AGE_MS,
  WEBSOCKET_INBOUND_JSON_PACK_STAGE_GRACE_MS,
} from '../../../src/hosts/lib/inbound-json-offload.ts';
import { createTestPipelineEnv, makeTestApiKey } from '../../pipelines/common/test-fixtures.ts';

afterEach(() => {
  vi.useRealTimers();
});

describe('ConnectionInboundPackPool', () => {
  it('routes multi-pack reads, tracks pack expiration against the 4h stage grace, and discards unreferenced packs', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const t0 = 1_700_000_000_000;
    vi.setSystemTime(t0);

    const apiKey = makeTestApiKey();
    const env = createTestPipelineEnv({ auth: { apiKey } });
    const pool = new ConnectionInboundPackPool(env.fileStore);

    await env.fileStore.put('durable/blob.txt', new TextEncoder().encode('durable'));

    const s1 = new InboundJsonOffloadSession(
      apiKey.id,
      env.repo,
      env.fileStore,
      WEBSOCKET_INBOUND_JSON_PACK_STAGE_GRACE_MS,
    );
    const v1 = s1.allocateVirtualKey('utf8');
    await s1.fileStore.put(v1, new TextEncoder().encode('pack-1-data'));
    expect(await s1.commit()).toBe(true);
    pool.register(s1);

    const s2 = new InboundJsonOffloadSession(
      apiKey.id,
      env.repo,
      env.fileStore,
      WEBSOCKET_INBOUND_JSON_PACK_STAGE_GRACE_MS,
    );
    const v2 = s2.allocateVirtualKey('utf8');
    await s2.fileStore.put(v2, new TextEncoder().encode('pack-2-data'));
    expect(await s2.commit()).toBe(true);
    pool.register(s2);

    const pack1Key = s1.getPackFileKey()!;
    const pack2Key = s2.getPackFileKey()!;
    expect(new TextDecoder().decode((await pool.fileStore.get(v1))!)).toBe('pack-1-data');
    expect(new TextDecoder().decode((await pool.fileStore.get(v2))!)).toBe('pack-2-data');
    expect(new TextDecoder().decode((await pool.fileStore.get('durable/blob.txt'))!)).toBe('durable');

    expect(pool.hasExpiredPack(new Set([v1, 'durable/blob.txt']), t0 + WEBSOCKET_INBOUND_JSON_PACK_MAX_AGE_MS - 1)).toBe(false);
    expect(pool.hasExpiredPack(new Set([v1]), t0 + WEBSOCKET_INBOUND_JSON_PACK_MAX_AGE_MS)).toBe(true);
    expect(pool.hasExpiredPack(new Set(['durable/blob.txt']), t0 + WEBSOCKET_INBOUND_JSON_PACK_MAX_AGE_MS)).toBe(false);
    expect(await env.repo.spilledFiles.claimCollectible('before-grace', t0 + WEBSOCKET_INBOUND_JSON_PACK_STAGE_GRACE_MS - 1, t0, 10)).toEqual([]);

    const toDiscard = pool.retireUnreferencedPackIds(new Set([v2]));
    expect(toDiscard).toEqual([s1.packId]);
    expect(pool.retireUnreferencedPackIds(new Set([v2]))).toEqual([]);
    await pool.discardPacks(toDiscard);

    expect(await env.fileStore.get(pack1Key)).toBeNull();
    expect(await pool.fileStore.get(v1)).toBeNull();
    expect(new TextDecoder().decode((await pool.fileStore.get(v2))!)).toBe('pack-2-data');

    await pool.discardAll();
    expect(await env.fileStore.get(pack2Key)).toBeNull();
    expect(await env.repo.spilledFiles.claimCollectible('verify', t0 + 2 * WEBSOCKET_INBOUND_JSON_PACK_STAGE_GRACE_MS, t0, 10)).toEqual([]);
  });
});
