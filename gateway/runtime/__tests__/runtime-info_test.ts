import { afterEach, beforeEach, test } from 'vitest';

import {
  getRuntimeInfo,
  getRuntimeLocation,
  initPluginsSupportedResolver,
} from '../src/runtime-info.ts';
import { initEnv, initRuntimeKind } from '@floway-dev/platform';
import { assertEquals, assertThrows } from '@floway-dev/test-utils';

// Restore global env, runtime kind, and plugins-supported resolver after each test.
afterEach(() => {
  initEnv(() => '');
  initRuntimeKind('node');
  initPluginsSupportedResolver(null);
});

test('getRuntimeLocation on Cloudflare returns request.cf.colo, uppercased', () => {
  initRuntimeKind('cloudflare');
  const request = new Request('https://example.test');
  Object.defineProperty(request, 'cf', { value: { colo: 'sjc' } });

  assertEquals(getRuntimeLocation(request), 'SJC');
});

test('getRuntimeLocation on Cloudflare throws when cf.colo is missing', () => {
  initRuntimeKind('cloudflare');
  const request = new Request('https://example.test');

  assertThrows(() => getRuntimeLocation(request), Error);
});

test('getRuntimeInfo reports pluginsSupported from the registered capability resolver', () => {
  const request = new Request('https://example.test');
  assertEquals(getRuntimeInfo(request), {
    kind: 'node',
    runtimeLocation: 'LOCAL',
    pluginsSupported: false,
  });

  initPluginsSupportedResolver(() => true);
  assertEquals(getRuntimeInfo(request), {
    kind: 'node',
    runtimeLocation: 'LOCAL',
    pluginsSupported: true,
  });
});

beforeEach(() => {
  initRuntimeKind('node');
});
