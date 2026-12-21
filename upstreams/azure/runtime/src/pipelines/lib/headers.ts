import type { AzureUpstreamConfig } from '../../config.ts';
import { secret, type HttpHeaders } from '@floway-dev/pipeline';
import type { HttpRequestBody } from '@floway-dev/protocols/common';

// https://docs.anthropic.com/en/api/versioning
const ANTHROPIC_VERSION = '2023-06-01';

export const openAIHeaders = (
  config: AzureUpstreamConfig,
  bodyKind: HttpRequestBody['kind'] = 'json',
): HttpHeaders =>
  bodyKind === 'json'
    ? [
        ['api-key', secret(config.apiKey)],
        ['content-type', 'application/json'],
      ]
    : [['api-key', secret(config.apiKey)]];

export const anthropicHeaders = (config: AzureUpstreamConfig): HttpHeaders => [
  ['x-api-key', secret(config.apiKey)],
  ['anthropic-version', ANTHROPIC_VERSION],
  ['content-type', 'application/json'],
];
