import { expect, test } from 'vitest';

import { baseConfig } from './fixtures.ts';
import type { CustomUpstreamConfig } from '../src/config.ts';
import { bareGeminiModelId, customActionUrl, geminiGenerateContentUrl, pathOverrideFor } from '../src/endpoints.ts';

test('pathOverrideFor falls back to defaults and applies overrides', () => {
  const { pathOverrides: _overrides, ...plain }: CustomUpstreamConfig = baseConfig;
  expect(pathOverrideFor(plain, '/chat/completions')).toBe('/v1/chat/completions');
  expect(pathOverrideFor(plain, '/messages')).toBe('/v1/messages');
  expect(pathOverrideFor(plain, '/v1beta/models')).toBe('/v1beta/models');
  expect(pathOverrideFor(baseConfig, '/messages')).toBe('/anthropic');
  expect(pathOverrideFor(baseConfig, '/v1beta/models')).toBe('/gemini/models');
});

test('customActionUrl strips trailing slashes so derived actions never produce double slashes', () => {
  const config: CustomUpstreamConfig = {
    ...baseConfig,
    baseUrl: 'https://proxy.example/api/?api-version=2024-06-01',
    pathOverrides: {
      '/messages': '/v1/messages/',
      '/responses': '/v1/responses/',
      '/v1beta/models': '/',
    },
  };

  expect(customActionUrl(config, pathOverrideFor(config, '/messages'), '/count_tokens').href)
    .toBe('https://proxy.example/api/v1/messages/count_tokens?api-version=2024-06-01');
  expect(customActionUrl(config, pathOverrideFor(config, '/responses'), '/compact').href)
    .toBe('https://proxy.example/api/v1/responses/compact?api-version=2024-06-01');
  expect(geminiGenerateContentUrl(config, 'gemini-2.5', 'countTokens').href)
    .toBe('https://proxy.example/api/gemini-2.5:countTokens?api-version=2024-06-01');
  expect(geminiGenerateContentUrl(config, 'gemini-2.5', 'streamGenerateContent').href)
    .toBe('https://proxy.example/api/gemini-2.5:streamGenerateContent?api-version=2024-06-01&alt=sse');
});

test('geminiGenerateContentUrl preserves baseUrl and override query parameters without corrupting them', () => {
  const config: CustomUpstreamConfig = {
    ...baseConfig,
    baseUrl: 'https://proxy.example/api?tenant=root',
    pathOverrides: {
      '/v1beta/models': '/provider/models/?alt=json&tag=a&tag=b',
    },
  };

  expect(bareGeminiModelId('models/native/model')).toBe('native/model');
  expect(geminiGenerateContentUrl(config, bareGeminiModelId('models/native/model'), 'streamGenerateContent').href)
    .toBe('https://proxy.example/api/provider/models/native%2Fmodel:streamGenerateContent?tenant=root&alt=sse&tag=a&tag=b');
  expect(geminiGenerateContentUrl(config, bareGeminiModelId('models/native/model'), 'countTokens').href)
    .toBe('https://proxy.example/api/provider/models/native%2Fmodel:countTokens?tenant=root&alt=json&tag=a&tag=b');
});
