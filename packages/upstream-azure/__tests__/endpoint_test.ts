import { expect, test } from 'vitest';

import {
  azureAnthropicMessagesUrl,
  azureDecisionUrl,
  azureOpenAIAudioTranscriptionUrl,
  azureOpenAIImagesUrl,
  azureOpenAIUrl,
} from '../src/endpoint.ts';

test.each([
  ['https://example.openai.azure.com/', 'https://example.openai.azure.com/openai/v1/responses'],
  ['https://example.openai.azure.com/openai/v1/', 'https://example.openai.azure.com/openai/v1/responses'],
  ['https://example.services.ai.azure.com/', 'https://example.services.ai.azure.com/openai/v1/responses'],
  ['https://example.services.ai.azure.com/api/projects/prod/', 'https://example.services.ai.azure.com/api/projects/prod/openai/v1/responses'],
  ['https://example.services.ai.azure.com/api/projects/prod/openai/v1', 'https://example.services.ai.azure.com/api/projects/prod/openai/v1/responses'],
  ['https://example.services.ai.azure.com/anthropic/v1', 'https://example.services.ai.azure.com/openai/v1/responses'],
] as const)('azureOpenAIUrl resolves %s to %s', (endpoint, expected) => {
  expect(azureOpenAIUrl(endpoint, '/responses')).toBe(expected);
});

test.each([
  ['https://example.openai.azure.com/', 'https://example.services.ai.azure.com/anthropic/v1/messages'],
  ['https://example.openai.azure.com/openai/v1', 'https://example.services.ai.azure.com/anthropic/v1/messages'],
  ['https://example.services.ai.azure.com/api/projects/prod', 'https://example.services.ai.azure.com/anthropic/v1/messages'],
  ['https://example.services.ai.azure.com/api/projects/prod/openai/v1', 'https://example.services.ai.azure.com/anthropic/v1/messages'],
  ['https://example.services.ai.azure.com/anthropic', 'https://example.services.ai.azure.com/anthropic/v1/messages'],
  ['https://example.services.ai.azure.com/anthropic/v1', 'https://example.services.ai.azure.com/anthropic/v1/messages'],
  ['https://example.services.ai.azure.com/anthropic/v1/messages', 'https://example.services.ai.azure.com/anthropic/v1/messages'],
] as const)('azureAnthropicMessagesUrl resolves %s to %s', (endpoint, expected) => {
  expect(azureAnthropicMessagesUrl(endpoint, '/v1/messages')).toBe(expected);
});

test('azureOpenAIImagesUrl attaches api-version=preview on generations and edits', () => {
  expect(azureOpenAIImagesUrl('https://example.services.ai.azure.com/api/projects/prod', '/images/generations'))
    .toBe('https://example.services.ai.azure.com/api/projects/prod/openai/v1/images/generations?api-version=preview');
  expect(azureOpenAIImagesUrl('https://example.openai.azure.com/openai/v1', '/images/edits'))
    .toBe('https://example.openai.azure.com/openai/v1/images/edits?api-version=preview');
});

test.each([
  ['https://example.openai.azure.com/', 'https://example.openai.azure.com/openai/deployments/transcribe%20deployment/audio/transcriptions?api-version=2025-04-01-preview'],
  ['https://example.openai.azure.com/openai/v1/', 'https://example.openai.azure.com/openai/deployments/transcribe%20deployment/audio/transcriptions?api-version=2025-04-01-preview'],
  ['https://example.services.ai.azure.com/', 'https://example.services.ai.azure.com/openai/deployments/transcribe%20deployment/audio/transcriptions?api-version=2025-04-01-preview'],
  ['https://example.services.ai.azure.com/api/projects/prod/', 'https://example.services.ai.azure.com/openai/deployments/transcribe%20deployment/audio/transcriptions?api-version=2025-04-01-preview'],
] as const)('azureOpenAIAudioTranscriptionUrl targets resource-scoped deployment for %s', (endpoint, expected) => {
  expect(azureOpenAIAudioTranscriptionUrl(endpoint, 'transcribe deployment')).toBe(expected);
});

test('azureDecisionUrl targets the resource host with System One path or custom override', () => {
  expect(azureDecisionUrl('https://example.services.ai.azure.com/api/projects/prod/openai/v1'))
    .toBe('https://example.services.ai.azure.com/providers/microsoft/v1/systemone');
  expect(azureDecisionUrl('https://example.services.ai.azure.com/api/projects/prod', '/custom/decision'))
    .toBe('https://example.services.ai.azure.com/custom/decision');
});
