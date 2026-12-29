import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  ConnectionInboundPackPool,
  forEachWebSocketMessageUtf8Chunk,
  InboundJsonOffloadSession,
  webSocketMessageUtf8ReachesThreshold,
} from '../../src/hosts/inbound-json-offload.ts';
import { createTestPipelineEnv, makeTestApiKey } from '../pipelines/common/test-fixtures.ts';
import { SPILLED_FILE_STAGE_GRACE_MS } from '@floway-dev/gateway-repo';

afterEach(() => {
  vi.useRealTimers();
});

describe('inbound-json-offload WebSocket helpers', () => {
  it('checks UTF-8 byte thresholds accurately across ASCII fast paths and multi-byte text', () => {
    expect(webSocketMessageUtf8ReachesThreshold({ kind: 'text', text: 'a'.repeat(10) }, 10)).toBe(true);
    expect(webSocketMessageUtf8ReachesThreshold({ kind: 'text', text: 'a'.repeat(3) }, 10)).toBe(false);
    // 4 CJK characters = 12 UTF-8 bytes (in the [threshold/3, threshold) middle band).
    expect(webSocketMessageUtf8ReachesThreshold({ kind: 'text', text: '中文测试' }, 12)).toBe(true);
    expect(webSocketMessageUtf8ReachesThreshold({ kind: 'text', text: '中文测试' }, 13)).toBe(false);
    // 3 surrogate-pair emojis = 6 UTF-16 code units = 12 UTF-8 bytes.
    expect(webSocketMessageUtf8ReachesThreshold({ kind: 'text', text: '😀😀😀' }, 12)).toBe(true);
    expect(webSocketMessageUtf8ReachesThreshold({ kind: 'text', text: '😀😀😀' }, 13)).toBe(false);
    expect(webSocketMessageUtf8ReachesThreshold({ kind: 'binary', bytes: new Uint8Array(10) }, 10)).toBe(true);
    expect(webSocketMessageUtf8ReachesThreshold({ kind: 'binary', bytes: new Uint8Array(9) }, 10)).toBe(false);
  });

  it('streams owned UTF-8 chunks without splitting surrogate pairs and supports early stop', async () => {
    const sample = 'ab😀cd中ef😀gh';
    const chunks: Uint8Array[] = [];
    const total = await forEachWebSocketMessageUtf8Chunk(
      { kind: 'text', text: sample },
      chunk => { chunks.push(chunk); },
      5,
    );

    const expected = new TextEncoder().encode(sample);
    expect(total).toBe(expected.byteLength);
    expect(chunks.length).toBeGreaterThan(2);
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    expect(new TextDecoder('utf-8', { fatal: true }).decode(merged)).toBe(sample);

    const stopped: Uint8Array[] = [];
    await forEachWebSocketMessageUtf8Chunk(
      { kind: 'binary', bytes: expected },
      chunk => {
        stopped.push(chunk);
        return false;
      },
      4,
    );
    expect(stopped).toHaveLength(1);
    expect(stopped[0]!.byteLength).toBe(4);
  });

  it('routes multi-pack reads, prunes unreferenced packs, and renews leases until all packs discard', async () => {
    vi.useFakeTimers();
    const t0 = 1_700_000_000_000;
    vi.setSystemTime(t0);

    const apiKey = makeTestApiKey();
    const env = createTestPipelineEnv({ auth: { apiKey } });
    const pool = new ConnectionInboundPackPool({
      repo: env.repo,
      underlyingFileStore: env.fileStore,
      leaseRenewIntervalMs: 1_000,
    });

    await env.fileStore.put('durable/blob.txt', new TextEncoder().encode('durable'));

    const s1 = new InboundJsonOffloadSession(apiKey.id, env.repo, env.fileStore);
    const v1 = s1.allocateVirtualKey('utf8');
    await s1.fileStore.put(v1, new TextEncoder().encode('pack-1-data'));
    expect(await s1.commit()).toBe(true);
    pool.register(s1);

    const s2 = new InboundJsonOffloadSession(apiKey.id, env.repo, env.fileStore);
    const v2 = s2.allocateVirtualKey('utf8');
    await s2.fileStore.put(v2, new TextEncoder().encode('pack-2-data'));
    expect(await s2.commit()).toBe(true);
    pool.register(s2);

    const pack1Key = s1.getPackFileKey()!;
    const pack2Key = s2.getPackFileKey()!;
    expect(new TextDecoder().decode((await pool.fileStore.get(v1))!)).toBe('pack-1-data');
    expect(new TextDecoder().decode((await pool.fileStore.get(v2))!)).toBe('pack-2-data');
    expect(new TextDecoder().decode((await pool.fileStore.get('durable/blob.txt'))!)).toBe('durable');

    // Lease timer extends `collect_after` past initial grace window.
    await vi.advanceTimersByTimeAsync(1_000);
    const renewSpy = vi.spyOn(env.repo.spilledFiles, 'renewStagedInboundPacks');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(renewSpy).toHaveBeenCalledTimes(1);
    expect(await env.repo.spilledFiles.claimCollectible('too-early', t0 + SPILLED_FILE_STAGE_GRACE_MS + 1_000, t0, 10)).toEqual([]);

    // Retire pack 1 while keeping pack 2; duplicate reconcile before discard does not re-queue pack 1.
    const toDiscard = pool.collectUnreferencedPackIds(new Set([v2]));
    expect(toDiscard).toEqual([s1.packId]);
    expect(pool.collectUnreferencedPackIds(new Set([v2]))).toEqual([]);
    await pool.discardPacks(toDiscard);

    expect(await env.fileStore.get(pack1Key)).toBeNull();
    expect(await pool.fileStore.get(v1)).toBeNull();
    expect(new TextDecoder().decode((await pool.fileStore.get(v2))!)).toBe('pack-2-data');

    await pool.discardAll();
    expect(await env.fileStore.get(pack2Key)).toBeNull();
    expect(await env.repo.spilledFiles.claimCollectible('verify', t0 + 10 * SPILLED_FILE_STAGE_GRACE_MS, t0, 10)).toEqual([]);

    // Lease timer stops once no packs remain.
    renewSpy.mockClear();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(renewSpy).not.toHaveBeenCalled();
  });
});
