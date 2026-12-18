import { describe, expect, test } from 'vitest';

import {
  checkWhitespaceOverflow,
  MAX_CONSECUTIVE_WHITESPACE,
  type WhitespaceOverflowResult,
} from '../../../../../src/pipelines/chat/common/lib/whitespace-overflow.ts';

const referenceCheckWhitespaceOverflow = (text: string, currentCount: number): WhitespaceOverflowResult => {
  let wsCount = currentCount;
  for (const ch of text) {
    if (ch === '\r' || ch === '\n' || ch === '\t') {
      wsCount++;
      if (wsCount > MAX_CONSECUTIVE_WHITESPACE) {
        return { count: wsCount, exceeded: true };
      }
    } else if (ch !== ' ') {
      wsCount = 0;
    }
  }
  return { count: wsCount, exceeded: false };
};

describe('checkWhitespaceOverflow', () => {
  test('matches character-by-character semantics across boundary and randomized inputs', () => {
    const edgeCases: ReadonlyArray<readonly [string, number]> = [
      ['', 0],
      ['', 15],
      ['', 25],
      ['     ', 12],
      ['     ', 25],
      ['  abc  ', 19],
      ['   \n  ', 5],
      ['a\n   ', 19],
      ['\n a   ', 19],
      ['\n\n a', 19],
      ['\n', 20],
      ['\n', 25],
      ['\r\n\t '.repeat(6), 0],
      ['{"a":1}\n\n\t\r  ', 0],
      [`a${'\n '.repeat(20)}b`, 0],
      [`a${'\n '.repeat(21)}b`, 0],
      [`${'\t'.repeat(10)}   ${'\n'.repeat(10)}`, 0],
      [`${'\t'.repeat(10)}   ${'\n'.repeat(11)}`, 0],
    ];

    for (const [text, currentCount] of edgeCases) {
      expect(checkWhitespaceOverflow(text, currentCount), JSON.stringify({ text, currentCount }))
        .toEqual(referenceCheckWhitespaceOverflow(text, currentCount));
    }

    const alphabet = [' ', '\n', '\r', '\t', 'a', '{', '"', '0'];
    let seed = 0x5f3759df;
    const nextRand = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed;
    };

    for (let trial = 0; trial < 1_000; trial++) {
      const length = nextRand() % 80;
      let text = '';
      for (let i = 0; i < length; i++) {
        text += alphabet[nextRand() % alphabet.length]!;
      }
      const currentCount = nextRand() % 26;
      expect(checkWhitespaceOverflow(text, currentCount)).toEqual(
        referenceCheckWhitespaceOverflow(text, currentCount),
      );
    }
  });

  test('stays linear without catastrophic backtracking on long space runs', { timeout: 5_000 }, () => {
    expect(checkWhitespaceOverflow(`${' '.repeat(100_000)}a\n`, 19)).toEqual({ count: 1, exceeded: false });
    expect(checkWhitespaceOverflow(`a${' '.repeat(100_000)}b\n`, 0)).toEqual({ count: 1, exceeded: false });
    expect(checkWhitespaceOverflow(`a${' '.repeat(100_000)}\n`, 0)).toEqual({ count: 1, exceeded: false });
  });
});
