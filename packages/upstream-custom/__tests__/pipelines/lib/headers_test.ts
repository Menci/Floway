import { describe, expect, test } from 'vitest';

import { parseCustomUpstreamConfig, type CustomUpstreamConfig } from '../../../src/config.ts';
import { resolveCustomHeaders } from '../../../src/pipelines/lib/headers.ts';
import { getHeader, getHeaders, isSecret, type HttpHeaders } from '@floway-dev/pipeline';
import { unwrapSecret } from '@floway-dev/pipeline/transport';

const buildConfig = (overrides: Partial<CustomUpstreamConfig> = {}): CustomUpstreamConfig =>
  parseCustomUpstreamConfig({
    baseUrl: 'https://custom.example.com',
    apiKey: 'sk-secret-key',
    endpoints: { openaiChatCompletions: {} },
    ingressHeadersRules: [],
    ...overrides,
  });

describe('resolveCustomHeaders', () => {
  test('emits repeated ingress header rules as separate entries in rule order and drops unconfigured inbound headers', () => {
    const config = buildConfig({
      ingressHeadersRules: [
        { key: 'x-route', value: 'first' },
        { key: 'x-route', value: null },
        { key: 'x-route', value: 'last' },
        { key: 'x-configured-only', value: 'fixed' },
      ],
    });
    const inbound: HttpHeaders = [
      ['X-Route', 'client-a'],
      ['x-route', 'client-b'],
      ['x-configured-only', 'client-spoof'],
      ['x-unconfigured', 'must-drop'],
    ];

    const headers = resolveCustomHeaders(config, 'bearer', inbound);
    const routeLines = headers.filter(([name]) => name.toLowerCase() === 'x-route');

    expect(routeLines).toEqual([
      ['x-route', 'first'],
      ['x-route', 'client-a'],
      ['x-route', 'client-b'],
      ['x-route', 'last'],
    ]);
    expect(getHeaders(headers, 'x-configured-only')).toEqual(['fixed']);
    expect(getHeaders(headers, 'x-unconfigured')).toEqual([]);
  });

  test('wraps protocol auth credentials in Secret for bearer, x-api-key, and x-goog-api-key', () => {
    const config = buildConfig({
      ingressHeadersRules: [{ key: 'x-operator-tag', value: 'plain-value' }],
    });

    const bearerHeaders = resolveCustomHeaders(config, 'bearer', []);
    const authValue = bearerHeaders.find(([name]) => name.toLowerCase() === 'authorization')?.[1];
    expect(isSecret(authValue)).toBe(true);
    expect(unwrapSecret(authValue!)).toBe('Bearer sk-secret-key');
    expect(getHeader(bearerHeaders, 'x-operator-tag')).toBe('plain-value');
    expect(getHeader(bearerHeaders, 'content-type')).toBe('application/json');

    const anthropicHeaders = resolveCustomHeaders(config, 'x-api-key', [], {
      anthropicBeta: ['context-1m', 'advanced-tool-use'],
    });
    const antKey = anthropicHeaders.find(([name]) => name.toLowerCase() === 'x-api-key')?.[1];
    expect(isSecret(antKey)).toBe(true);
    expect(unwrapSecret(antKey!)).toBe('sk-secret-key');
    expect(getHeader(anthropicHeaders, 'anthropic-version')).toBe('2023-06-01');
    expect(getHeader(anthropicHeaders, 'anthropic-beta')).toBe('context-1m,advanced-tool-use');

    const geminiHeaders = resolveCustomHeaders(config, 'x-goog-api-key', []);
    const googKey = geminiHeaders.find(([name]) => name.toLowerCase() === 'x-goog-api-key')?.[1];
    expect(isSecret(googKey)).toBe(true);
    expect(unwrapSecret(googKey!)).toBe('sk-secret-key');
  });

  test('applies protocol credentials and Content-Type authoritatively after rules so credentials cannot be overwritten', () => {
    const unvalidatedConfig: CustomUpstreamConfig = {
      ...buildConfig(),
      ingressHeadersRules: [
        { key: 'authorization', value: 'Bearer spoofed' },
        { key: 'x-api-key', value: 'spoofed-ant' },
        { key: 'x-goog-api-key', value: 'spoofed-goog' },
        { key: 'content-type', value: 'text/plain' },
        { key: 'anthropic-beta', value: 'spoofed-beta' },
        { key: 'x-ok', value: 'kept' },
      ],
    };

    const bearerHeaders = resolveCustomHeaders(unvalidatedConfig, 'bearer', []);
    const authEntries = bearerHeaders.filter(([name]) => name.toLowerCase() === 'authorization');
    expect(authEntries).toHaveLength(1);
    expect(isSecret(authEntries[0]![1])).toBe(true);
    expect(unwrapSecret(authEntries[0]![1])).toBe('Bearer sk-secret-key');
    expect(bearerHeaders.filter(([name]) => name.toLowerCase() === 'x-api-key')).toEqual([]);
    expect(bearerHeaders.filter(([name]) => name.toLowerCase() === 'x-goog-api-key')).toEqual([]);
    expect(getHeaders(bearerHeaders, 'content-type')).toEqual(['application/json']);
    expect(getHeader(bearerHeaders, 'x-ok')).toBe('kept');

    const anthropicHeaders = resolveCustomHeaders(unvalidatedConfig, 'x-api-key', [], {
      anthropicBeta: ['real-beta'],
    });
    const antEntries = anthropicHeaders.filter(([name]) => name.toLowerCase() === 'x-api-key');
    expect(antEntries).toHaveLength(1);
    expect(unwrapSecret(antEntries[0]![1])).toBe('sk-secret-key');
    expect(getHeaders(anthropicHeaders, 'anthropic-beta')).toEqual(['real-beta']);

    const emptyKeyConfig: CustomUpstreamConfig = { ...unvalidatedConfig, apiKey: '' };
    const anonymousHeaders = resolveCustomHeaders(emptyKeyConfig, 'bearer', []);
    expect(anonymousHeaders.filter(([name]) => name.toLowerCase() === 'authorization')).toEqual([]);
    expect(anonymousHeaders.filter(([name]) => name.toLowerCase() === 'x-api-key')).toEqual([]);
    expect(anonymousHeaders.filter(([name]) => name.toLowerCase() === 'x-goog-api-key')).toEqual([]);
  });

  test('omits Content-Type for multipart bodies and preserves operator anthropic-version override', () => {
    const config = buildConfig({
      ingressHeadersRules: [{ key: 'anthropic-version', value: '2024-01-01' }],
    });

    const multipartHeaders = resolveCustomHeaders(config, 'bearer', [], { bodyKind: 'multipart' });
    expect(getHeader(multipartHeaders, 'content-type')).toBeUndefined();

    const anthropicHeaders = resolveCustomHeaders(config, 'x-api-key', [], { anthropicBeta: [] });
    expect(getHeader(anthropicHeaders, 'anthropic-version')).toBe('2024-01-01');
    expect(getHeader(anthropicHeaders, 'anthropic-beta')).toBeUndefined();
  });
});
