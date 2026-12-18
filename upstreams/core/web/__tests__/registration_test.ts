import { expect, test } from 'vitest';

import { upstreamWebRegistry } from '../src/registration';
import { createMockUpstreamWebRegistration, withMockUpstreamWebRegistrations } from './testing';

test('upstreamWebRegistry registers open kind slugs and rejects duplicate or malformed kinds', () => {
  const plugin = createMockUpstreamWebRegistration('acme-ai');

  withMockUpstreamWebRegistrations([], () => {
    upstreamWebRegistry.register(plugin);
    expect(upstreamWebRegistry.has('acme-ai')).toBe(true);
    expect(upstreamWebRegistry.get('acme-ai')).toBe(plugin);
    expect(() => upstreamWebRegistry.register(createMockUpstreamWebRegistration('acme-ai'))).toThrow();
    expect(() => upstreamWebRegistry.register(createMockUpstreamWebRegistration('Bad_Kind'))).toThrow(TypeError);
  });
});
