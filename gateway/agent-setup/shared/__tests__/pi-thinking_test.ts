import { expect, test } from 'vitest';

import { piThinkingLevelMap } from '../src/pi-thinking.ts';

test('represents unsupported effort counts as an explicit result and maps can_disable across reasoning modes', () => {
  expect(piThinkingLevelMap({ effort: { supported: ['a', 'b', 'c', 'd', 'e', 'f', 'g'], default: 'a' } }, 'model')).toMatchObject({ supported: false });
  expect(piThinkingLevelMap({ adaptive: true }, 'model')).toEqual({
    supported: true,
    map: { off: null, minimal: null, low: null, medium: null, high: 'high', xhigh: null, max: null },
  });
  expect(piThinkingLevelMap({ adaptive: true, can_disable: true }, 'model')).toEqual({
    supported: true,
    map: { off: 'off', minimal: null, low: null, medium: null, high: 'high', xhigh: null, max: null },
  });
  expect(piThinkingLevelMap({ effort: { supported: ['low', 'high'], default: 'high' } }, 'model')).toEqual({
    supported: true,
    map: { off: null, minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: null },
  });
  expect(piThinkingLevelMap({ effort: { supported: ['low', 'high'], default: 'high' }, can_disable: true }, 'model')).toEqual({
    supported: true,
    map: { off: 'none', minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: null },
  });
  expect(piThinkingLevelMap({ effort: { supported: ['low', 'high'], default: 'high' }, adaptive: true, can_disable: true }, 'model')).toEqual({
    supported: true,
    map: { off: 'off', minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: null },
  });
  expect(piThinkingLevelMap(undefined, 'model')).toEqual({
    supported: true,
    map: { off: 'off', minimal: null, low: null, medium: null, high: null, xhigh: null, max: null },
  });
});
