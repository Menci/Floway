import { expect, test, vi } from 'vitest';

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

test('upstreamWebRegistry layers pluginOverlay > builtin > degradedFallback and notifies subscribers', () => {
  const builtinCopilot = createMockUpstreamWebRegistration('copilot', { displayName: 'Built-in Copilot' });
  const pluginCopilot = createMockUpstreamWebRegistration('copilot', { displayName: 'Plugin Copilot' });
  const degradedCopilot = createMockUpstreamWebRegistration('copilot', { displayName: 'Degraded Copilot' });
  const pluginAcme = createMockUpstreamWebRegistration('acme-ai', { displayName: 'Plugin Acme' });
  const degradedAcme = createMockUpstreamWebRegistration('acme-ai', { displayName: 'Degraded Acme' });

  withMockUpstreamWebRegistrations([builtinCopilot], () => {
    const listener = vi.fn();
    const unsubscribe = upstreamWebRegistry.subscribe(listener);
    const v0 = upstreamWebRegistry.getVersion();

    try {
      upstreamWebRegistry.setDegradedFallback(degradedCopilot);
      upstreamWebRegistry.setDegradedFallback(degradedAcme);
      expect(upstreamWebRegistry.get('copilot')).toBe(builtinCopilot);
      expect(upstreamWebRegistry.get('acme-ai')).toBe(degradedAcme);
      expect(upstreamWebRegistry.isBuiltin('copilot')).toBe(true);
      expect(upstreamWebRegistry.isBuiltin('acme-ai')).toBe(false);
      expect(upstreamWebRegistry.isDegraded('copilot')).toBe(false);
      expect(upstreamWebRegistry.isDegraded('acme-ai')).toBe(true);
      expect(upstreamWebRegistry.getPluginOwner('acme-ai')).toBeNull();
      expect(upstreamWebRegistry.kinds()).toEqual(['copilot', 'acme-ai']);

      upstreamWebRegistry.setPluginOverlay('plugin-a', [pluginCopilot, pluginAcme]);
      expect(upstreamWebRegistry.get('copilot')).toBe(pluginCopilot);
      expect(upstreamWebRegistry.get('acme-ai')).toBe(pluginAcme);
      expect(upstreamWebRegistry.isDegraded('acme-ai')).toBe(false);
      expect(upstreamWebRegistry.getPluginOwner('copilot')).toBe('plugin-a');
      expect(upstreamWebRegistry.getPluginOwner('acme-ai')).toBe('plugin-a');
      expect(upstreamWebRegistry.list()).toEqual([pluginCopilot, pluginAcme]);

      expect(() => upstreamWebRegistry.setPluginOverlay('plugin-b', [createMockUpstreamWebRegistration('acme-ai')]))
        .toThrow(/conflicts with plugin "plugin-a"/i);

      upstreamWebRegistry.clearPluginOverlay('plugin-a');
      expect(upstreamWebRegistry.get('copilot')).toBe(builtinCopilot);
      expect(upstreamWebRegistry.get('acme-ai')).toBe(degradedAcme);
      expect(upstreamWebRegistry.isDegraded('acme-ai')).toBe(true);
      expect(upstreamWebRegistry.getPluginOwner('copilot')).toBeNull();

      upstreamWebRegistry.clearDegradedFallback('acme-ai');
      expect(upstreamWebRegistry.has('acme-ai')).toBe(false);
      expect(upstreamWebRegistry.isDegraded('acme-ai')).toBe(false);

      upstreamWebRegistry.clearAllPluginStateForTesting();
      expect(upstreamWebRegistry.getVersion()).toBeGreaterThan(v0);
      expect(listener.mock.calls.length).toBeGreaterThanOrEqual(4);
    } finally {
      unsubscribe();
    }

    const callsAfterUnsub = listener.mock.calls.length;
    upstreamWebRegistry.setDegradedFallback(degradedAcme);
    expect(listener.mock.calls.length).toBe(callsAfterUnsub);
  });
});
