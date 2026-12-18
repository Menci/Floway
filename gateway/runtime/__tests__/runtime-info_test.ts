import { afterEach, beforeEach, test } from 'vitest';

import {
  getRuntimeInfo,
  getRuntimeLocation,
} from '../src/runtime-info.ts';
import { initEnv, initRuntimeKind } from '@floway-dev/platform';
import { assertEquals, assertThrows } from '@floway-dev/test-utils';

// Restore global env and runtime kind after each test.
afterEach(() => {
  initEnv(() => '');
  initRuntimeKind('node');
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

test('getRuntimeInfo reports runtime kind and location', () => {
  const request = new Request('https://example.test');
  assertEquals(getRuntimeInfo(request), {
    kind: 'node',
    runtimeLocation: 'LOCAL',
  });
});

beforeEach(() => {
  initRuntimeKind('node');
});
