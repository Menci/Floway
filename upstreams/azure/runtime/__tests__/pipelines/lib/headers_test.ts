import { describe, expect, test } from 'vitest';

import { parseAzureUpstreamConfig } from '../../../src/config.ts';
import { anthropicHeaders, openAIHeaders } from '../../../src/pipelines/lib/headers.ts';
import { getHeader, isSecret, unwrapSecret } from '@floway-dev/pipeline';

describe('Azure pipeline headers', () => {
  const config = parseAzureUpstreamConfig({
    endpoint: 'https://example.openai.azure.com',
    apiKey: 'az-secret-key',
  });

  test('openAIHeaders wraps api-key in Secret and includes content-type only for JSON bodies', () => {
    const jsonHeaders = openAIHeaders(config);
    const jsonKey = jsonHeaders.find(([name]) => name.toLowerCase() === 'api-key')?.[1];
    expect(isSecret(jsonKey)).toBe(true);
    expect(unwrapSecret(jsonKey!)).toBe('az-secret-key');
    expect(getHeader(jsonHeaders, 'content-type')).toBe('application/json');

    const multipartHeaders = openAIHeaders(config, 'multipart');
    const multipartKey = multipartHeaders.find(([name]) => name.toLowerCase() === 'api-key')?.[1];
    expect(isSecret(multipartKey)).toBe(true);
    expect(unwrapSecret(multipartKey!)).toBe('az-secret-key');
    expect(getHeader(multipartHeaders, 'content-type')).toBeUndefined();
  });

  test('anthropicHeaders wraps x-api-key in Secret and sets anthropic-version and content-type', () => {
    const headers = anthropicHeaders(config);
    const key = headers.find(([name]) => name.toLowerCase() === 'x-api-key')?.[1];
    expect(isSecret(key)).toBe(true);
    expect(unwrapSecret(key!)).toBe('az-secret-key');
    expect(getHeader(headers, 'anthropic-version')).toBe('2023-06-01');
    expect(getHeader(headers, 'content-type')).toBe('application/json');
    expect(getHeader(headers, 'anthropic-beta')).toBeUndefined();
  });
});
