import { describe, expect, it } from 'vitest';

import {
  webSocketMessageUtf8ChunksForTesting,
  webSocketMessageUtf8ReachesThresholdForTesting,
} from '../../../../src/pipelines/common/lib/inbound-decode.ts';

describe('inbound-decode WebSocket UTF-8 helpers', () => {
  it('checks WebSocket message UTF-8 byte thresholds across fast paths and multi-byte text', () => {
    expect(webSocketMessageUtf8ReachesThresholdForTesting({ kind: 'text', text: 'a'.repeat(10) }, 10)).toBe(true);
    expect(webSocketMessageUtf8ReachesThresholdForTesting({ kind: 'text', text: 'a'.repeat(3) }, 10)).toBe(false);
    // 4 CJK characters = 4 UTF-16 code units = 12 UTF-8 bytes.
    expect(webSocketMessageUtf8ReachesThresholdForTesting({ kind: 'text', text: '中文测试' }, 12)).toBe(true);
    // 3 surrogate-pair emojis = 6 UTF-16 code units = 12 UTF-8 bytes.
    expect(webSocketMessageUtf8ReachesThresholdForTesting({ kind: 'text', text: '😀😀😀' }, 12)).toBe(true);
    expect(webSocketMessageUtf8ReachesThresholdForTesting({ kind: 'text', text: '😀😀😀' }, 13)).toBe(false);
    expect(webSocketMessageUtf8ReachesThresholdForTesting({ kind: 'binary', bytes: new Uint8Array(10) }, 10)).toBe(true);
    expect(webSocketMessageUtf8ReachesThresholdForTesting({ kind: 'binary', bytes: new Uint8Array(9) }, 10)).toBe(false);
  });

  it('yields non-aliasing UTF-8 text chunks without splitting surrogate pairs and slices binary messages', () => {
    const sample = 'ab😀cd中ef😀gh';
    const chunks = [...webSocketMessageUtf8ChunksForTesting({ kind: 'text', text: sample }, 5)];

    const expected = new TextEncoder().encode(sample);
    const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
    expect(total).toBe(expected.byteLength);
    expect(chunks.length).toBeGreaterThan(2);
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    expect(new TextDecoder('utf-8', { fatal: true }).decode(merged)).toBe(sample);

    const binaryChunks = [...webSocketMessageUtf8ChunksForTesting({ kind: 'binary', bytes: expected }, 4)];
    expect(binaryChunks.length).toBe(Math.ceil(expected.byteLength / 4));
    expect(binaryChunks[0]!.byteLength).toBe(4);
    expect(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(binaryChunks))).toBe(sample);
  });
});
