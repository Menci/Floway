import { describe, expect, test } from 'vitest';

import { parseAzureUpstreamConfig } from '../../../src/config.ts';
import { anthropicHeaders, openAiHeaders } from '../../../src/pipelines/lib/headers.ts';
import { getHeader, isSecret } from '@floway-dev/pipeline';
import { unwrapSecret } from '@floway-dev/pipeline/transport';

describe('Azure pipeline headers', () => {
  const config = parseAzureUpstreamConfig({
    endpoint: 'https://example.openai.azure.com',
    apiKey: 'az-secret-key',
  });

  test('openAiHeaders wraps api-key in Secret and includes content-type only for JSON bodies', () => {
    const jsonHeaders = openAiHeaders(config);
    const jsonKey = jsonHeaders.find(([name]) => name.toLowerCase() === 'api-key')?.[1];
    expect(isSecret(jsonKey)).toBe(true);
    expect(unwrapSecret(jsonKey!)).toBe('az-secret-key');
    expect(getHeader(jsonHeaders, 'content-type')).toBe('application/json');

    const multipartHeaders = openAiHeaders(config, 'multipart');
    const multipartKey = multipartHeaders.find(([name]) => name.toLowerCase() === 'api-key')?.[1];
    expect(isSecret(multipartKey)).toBe(true);
    expect(unwrapSecret(multipartKey!)).toBe('az-secret-key');
    expect(getHeader(multipartHeaders, 'content-type')).toBeUndefined();
  });

  test('anthropicHeaders wraps x-api-key in Secret and appends anthropic-beta only when non-empty', () => {
    const withBeta = anthropicHeaders(config, ['context-1m', 'advanced-tool-use']);
    const withBetaKey = withBeta.find(([name]) => name.toLowerCase() === 'x-api-key')?.[1];
    expect(isSecret(withBetaKey)).toBe(true);
    expect(unwrapSecret(withBetaKey!)).toBe('az-secret-key');
    expect(getHeader(withBeta, 'anthropic-version')).toBe('2023-06-01');
    expect(getHeader(withBeta, 'content-type')).toBe('application/json');
    expect(getHeader(withBeta, 'anthropic-beta')).toBe('context-1m,advanced-tool-use');

    const withoutBeta = anthropicHeaders(config, []);
    expect(getHeader(withoutBeta, 'anthropic-beta')).toBeUndefined();
  });
});
