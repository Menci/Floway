import { afterEach, describe, expect, test } from 'vitest';

import {
  OPTIONAL_FLAG_IDS,
  upstreamRegistry,
  type FlagDefaults,
  type UpstreamRegistration,
} from '../src/index.ts';

const EMPTY_FLAG_DEFAULTS = Object.fromEntries(
  OPTIONAL_FLAG_IDS.map(id => [id, false]),
) as FlagDefaults;

const stubRegistration = (kind: UpstreamRegistration['kind']): UpstreamRegistration => ({
  kind,
  defaultFlags: EMPTY_FLAG_DEFAULTS,
  catalogMode: 'remote',
  pipelines: {},
  getModels: async () => [],
});

describe('upstreamRegistry', () => {
  const snapshot = upstreamRegistry.list();

  afterEach(() => {
    upstreamRegistry.replaceAllForTesting(snapshot);
  });

  test('registers, looks up, lists, and rejects duplicate kinds', () => {
    const custom = stubRegistration('custom');
    const azure = stubRegistration('azure');

    upstreamRegistry.replaceAllForTesting([]);
    upstreamRegistry.register(custom);
    upstreamRegistry.register(azure);

    expect(upstreamRegistry.get('custom')).toBe(custom);
    expect(upstreamRegistry.get('azure')).toBe(azure);
    expect(upstreamRegistry.list()).toEqual([custom, azure]);
    expect(() => upstreamRegistry.register(stubRegistration('custom'))).toThrow(/already registered/i);
    expect(() => upstreamRegistry.get('vertex')).toThrow(/not registered/i);
  });

  test('replaceAllForTesting swaps registrations atomically and rejects duplicates', () => {
    const ollama = stubRegistration('ollama');
    upstreamRegistry.replaceAllForTesting([ollama]);
    expect(upstreamRegistry.list()).toEqual([ollama]);
    expect(() => upstreamRegistry.replaceAllForTesting([ollama, stubRegistration('ollama')])).toThrow(/already registered/i);
  });
});
