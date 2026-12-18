import { expect, test, vi } from 'vitest';

import { replaceUpstreamWebRegistrationsForTesting, upstreamWebRegistry } from '../src/registration';
import { createMockUpstreamWebRegistration, withMockUpstreamWebRegistrations } from './testing';

test('upstreamWebRegistry registers open kind slugs', () => {
  const plugin = createMockUpstreamWebRegistration('acme-ai');

  withMockUpstreamWebRegistrations([], () => {
    upstreamWebRegistry.register(plugin);
    expect(upstreamWebRegistry.has('acme-ai')).toBe(true);
    expect(upstreamWebRegistry.get('acme-ai')).toBe(plugin);
  });
});

test('upstreamWebRegistry layers pluginOverlay > builtin > degradedFallback, returns change booleans, and notifies once per change', () => {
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
      expect(upstreamWebRegistry.find('copilot')).toBe(builtinCopilot);
      expect(upstreamWebRegistry.find('acme-ai')).toBeUndefined();

      expect(upstreamWebRegistry.setDegradedFallback(degradedCopilot)).toBe(true);
      expect(upstreamWebRegistry.setDegradedFallback(degradedCopilot)).toBe(false);
      expect(upstreamWebRegistry.setDegradedFallback(degradedAcme)).toBe(true);
      expect(listener).toHaveBeenCalledTimes(2);
      expect(upstreamWebRegistry.getVersion()).toBe(v0 + 2);
      expect(upstreamWebRegistry.find('copilot')).toBe(builtinCopilot);
      expect(upstreamWebRegistry.find('acme-ai')).toBe(degradedAcme);
      expect(upstreamWebRegistry.get('copilot')).toBe(builtinCopilot);
      expect(upstreamWebRegistry.get('acme-ai')).toBe(degradedAcme);
      expect(upstreamWebRegistry.isBuiltin('copilot')).toBe(true);
      expect(upstreamWebRegistry.isBuiltin('acme-ai')).toBe(false);
      expect(upstreamWebRegistry.isDegraded('copilot')).toBe(false);
      expect(upstreamWebRegistry.isDegraded('acme-ai')).toBe(true);
      expect(upstreamWebRegistry.getPluginOwner('acme-ai')).toBeNull();
      expect(upstreamWebRegistry.kinds()).toEqual(['copilot', 'acme-ai']);

      expect(upstreamWebRegistry.setPluginOverlay('plugin-a', [pluginCopilot, pluginAcme])).toBe(true);
      expect(listener).toHaveBeenCalledTimes(3);
      expect(upstreamWebRegistry.getVersion()).toBe(v0 + 3);
      expect(upstreamWebRegistry.find('copilot')).toBe(pluginCopilot);
      expect(upstreamWebRegistry.find('acme-ai')).toBe(pluginAcme);
      expect(upstreamWebRegistry.get('copilot')).toBe(pluginCopilot);
      expect(upstreamWebRegistry.get('acme-ai')).toBe(pluginAcme);
      expect(upstreamWebRegistry.isDegraded('acme-ai')).toBe(false);
      expect(upstreamWebRegistry.getPluginOwner('copilot')).toBe('plugin-a');
      expect(upstreamWebRegistry.getPluginOwner('acme-ai')).toBe('plugin-a');
      expect(upstreamWebRegistry.list()).toEqual([pluginCopilot, pluginAcme]);

      expect(upstreamWebRegistry.clearPluginOverlay('plugin-a')).toBe(true);
      expect(upstreamWebRegistry.get('copilot')).toBe(builtinCopilot);
      expect(upstreamWebRegistry.get('acme-ai')).toBe(degradedAcme);
      expect(upstreamWebRegistry.isDegraded('acme-ai')).toBe(true);
      expect(upstreamWebRegistry.getPluginOwner('copilot')).toBeNull();

      expect(upstreamWebRegistry.clearDegradedFallback('acme-ai')).toBe(true);
      expect(upstreamWebRegistry.clearDegradedFallback('acme-ai')).toBe(false);
      expect(upstreamWebRegistry.has('acme-ai')).toBe(false);
      expect(upstreamWebRegistry.find('acme-ai')).toBeUndefined();
      expect(upstreamWebRegistry.isDegraded('acme-ai')).toBe(false);

      expect(upstreamWebRegistry.setPluginOverlay('plugin-a', [pluginAcme])).toBe(true);
      expect(upstreamWebRegistry.setDegradedFallback(degradedAcme)).toBe(true);
      const callsBeforeClearAll = listener.mock.calls.length;
      let sawCleanState = false;
      const checkClean = () => {
        sawCleanState = upstreamWebRegistry.find('acme-ai') === undefined
          && upstreamWebRegistry.getPluginOwner('acme-ai') === null
          && !upstreamWebRegistry.isDegraded('acme-ai');
      };
      const unsubCheck = upstreamWebRegistry.subscribe(checkClean);
      try {
        expect(upstreamWebRegistry.clearAllPluginStateForTesting()).toBe(true);
      } finally {
        unsubCheck();
      }
      expect(listener).toHaveBeenCalledTimes(callsBeforeClearAll + 1);
      expect(sawCleanState).toBe(true);
      expect(upstreamWebRegistry.clearAllPluginStateForTesting()).toBe(false);
      expect(listener).toHaveBeenCalledTimes(callsBeforeClearAll + 1);

      expect(upstreamWebRegistry.setDegradedFallback(degradedAcme)).toBe(true);
      const callsBeforeReplace = listener.mock.calls.length;
      const versionBeforeReplace = upstreamWebRegistry.getVersion();
      expect(() => replaceUpstreamWebRegistrationsForTesting([builtinCopilot, createMockUpstreamWebRegistration('copilot')]))
        .toThrow();
      expect(upstreamWebRegistry.find('acme-ai')).toBe(degradedAcme);
      expect(upstreamWebRegistry.getVersion()).toBe(versionBeforeReplace);
      expect(listener).toHaveBeenCalledTimes(callsBeforeReplace);

      replaceUpstreamWebRegistrationsForTesting([builtinCopilot]);
      expect(upstreamWebRegistry.find('acme-ai')).toBeUndefined();
      expect(listener).toHaveBeenCalledTimes(callsBeforeReplace + 1);
      expect(upstreamWebRegistry.getVersion()).toBeGreaterThan(versionBeforeReplace);
    } finally {
      unsubscribe();
    }

    const callsAfterUnsub = listener.mock.calls.length;
    expect(upstreamWebRegistry.setDegradedFallback(degradedAcme)).toBe(true);
    expect(listener).toHaveBeenCalledTimes(callsAfterUnsub);
  });
});
