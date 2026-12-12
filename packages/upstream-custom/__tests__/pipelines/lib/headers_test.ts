import { describe, expect, test } from 'vitest';

import { parseCustomUpstreamConfig, type CustomUpstreamConfig } from '../../../src/config.ts';
import { applyCustomProtocolHeaders } from '../../../src/pipelines/lib/headers.ts';
import { getHeader, getHeaders, isSecret, unwrapSecret, type HttpHeaders } from '@floway-dev/pipeline';

const buildConfig = (overrides: Partial<CustomUpstreamConfig> = {}): CustomUpstreamConfig =>
  parseCustomUpstreamConfig({
    baseUrl: 'https://custom.example.com',
    apiKey: 'sk-secret-key',
    endpoints: { openaiChatCompletions: {} },
    ingressHeadersRules: [],
    ...overrides,
  });

describe('applyCustomProtocolHeaders', () => {
  test('wraps protocol auth credentials in Secret for bearer, x-api-key, and x-goog-api-key while preserving base headers', () => {
    const config = buildConfig();
    const baseHeaders: HttpHeaders = [['x-operator-tag', 'plain-value']];

    const bearerHeaders = applyCustomProtocolHeaders(config, 'bearer', baseHeaders);
    const authValue = bearerHeaders.find(([name]) => name === 'authorization')?.[1];
    expect(isSecret(authValue)).toBe(true);
    expect(unwrapSecret(authValue!)).toBe('Bearer sk-secret-key');
    expect(bearerHeaders.map(([name]) => name)).toEqual(['x-operator-tag', 'authorization', 'content-type']);
    expect(getHeader(bearerHeaders, 'x-operator-tag')).toBe('plain-value');
    expect(getHeader(bearerHeaders, 'content-type')).toBe('application/json');

    const anthropicHeaders = applyCustomProtocolHeaders(config, 'x-api-key', baseHeaders);
    const antKey = anthropicHeaders.find(([name]) => name.toLowerCase() === 'x-api-key')?.[1];
    expect(isSecret(antKey)).toBe(true);
    expect(unwrapSecret(antKey!)).toBe('sk-secret-key');
    expect(getHeader(anthropicHeaders, 'anthropic-version')).toBe('2023-06-01');
    expect(getHeader(anthropicHeaders, 'anthropic-beta')).toBeUndefined();

    const geminiHeaders = applyCustomProtocolHeaders(config, 'x-goog-api-key', baseHeaders);
    const googKey = geminiHeaders.find(([name]) => name.toLowerCase() === 'x-goog-api-key')?.[1];
    expect(isSecret(googKey)).toBe(true);
    expect(unwrapSecret(googKey!)).toBe('sk-secret-key');
  });

  test('applies protocol credentials and Content-Type authoritatively over spoofed base headers', () => {
    const config = buildConfig();
    const spoofedBase: HttpHeaders = [
      ['authorization', 'Bearer spoofed'],
      ['x-api-key', 'spoofed-ant'],
      ['x-goog-api-key', 'spoofed-goog'],
      ['content-type', 'text/plain'],
      ['x-ok', 'kept'],
    ];

    const bearerHeaders = applyCustomProtocolHeaders(config, 'bearer', spoofedBase);
    const authEntries = bearerHeaders.filter(([name]) => name.toLowerCase() === 'authorization');
    expect(authEntries).toHaveLength(1);
    expect(isSecret(authEntries[0]![1])).toBe(true);
    expect(unwrapSecret(authEntries[0]![1])).toBe('Bearer sk-secret-key');
    expect(bearerHeaders.filter(([name]) => name.toLowerCase() === 'x-api-key')).toEqual([]);
    expect(bearerHeaders.filter(([name]) => name.toLowerCase() === 'x-goog-api-key')).toEqual([]);
    expect(getHeaders(bearerHeaders, 'content-type')).toEqual(['application/json']);
    expect(getHeader(bearerHeaders, 'x-ok')).toBe('kept');

    const anthropicHeaders = applyCustomProtocolHeaders(config, 'x-api-key', spoofedBase);
    const antEntries = anthropicHeaders.filter(([name]) => name.toLowerCase() === 'x-api-key');
    expect(antEntries).toHaveLength(1);
    expect(unwrapSecret(antEntries[0]![1])).toBe('sk-secret-key');
    expect(anthropicHeaders.filter(([name]) => name.toLowerCase() === 'authorization')).toEqual([]);
    expect(anthropicHeaders.filter(([name]) => name.toLowerCase() === 'x-goog-api-key')).toEqual([]);

    const emptyKeyConfig: CustomUpstreamConfig = { ...config, apiKey: '' };
    const anonymousHeaders = applyCustomProtocolHeaders(emptyKeyConfig, 'bearer', spoofedBase);
    expect(anonymousHeaders.filter(([name]) => name.toLowerCase() === 'authorization')).toEqual([]);
    expect(anonymousHeaders.filter(([name]) => name.toLowerCase() === 'x-api-key')).toEqual([]);
    expect(anonymousHeaders.filter(([name]) => name.toLowerCase() === 'x-goog-api-key')).toEqual([]);

    const anonymousAnthropic = applyCustomProtocolHeaders(emptyKeyConfig, 'x-api-key', []);
    expect(getHeader(anonymousAnthropic, 'anthropic-version')).toBeUndefined();
  });

  test('omits Content-Type for multipart bodies and preserves operator anthropic-version override', () => {
    const config = buildConfig();
    const baseHeaders: HttpHeaders = [
      ['anthropic-version', '2024-01-01'],
      ['content-type', 'text/plain'],
    ];

    const multipartHeaders = applyCustomProtocolHeaders(config, 'bearer', baseHeaders, { bodyKind: 'multipart' });
    expect(getHeader(multipartHeaders, 'content-type')).toBeUndefined();

    const anthropicHeaders = applyCustomProtocolHeaders(config, 'x-api-key', baseHeaders);
    expect(getHeader(anthropicHeaders, 'anthropic-version')).toBe('2024-01-01');
  });
});
