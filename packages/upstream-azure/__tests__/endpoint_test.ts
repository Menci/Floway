import { describe, expect, test } from 'vitest';

import {
  azureAnthropicBaseUrl,
  azureDeploymentScopedOpenAIAudioTranscriptionUrl,
  azureOpenAiV1Url,
  azureResourceRootUrl,
} from '../src/endpoint.ts';
import { joinBaseAndPath } from '@floway-dev/upstream';

describe('Azure endpoint URL derivation', () => {
  test('audio transcription selects the deployment on every admitted endpoint shape', () => {
    const endpoints = [
      ['https://example.openai.azure.com/', 'https://example.openai.azure.com/openai/deployments/transcribe%20deployment/audio/transcriptions?api-version=2025-04-01-preview'],
      ['https://example.openai.azure.com/openai/v1/', 'https://example.openai.azure.com/openai/deployments/transcribe%20deployment/audio/transcriptions?api-version=2025-04-01-preview'],
      ['https://example.services.ai.azure.com/', 'https://example.services.ai.azure.com/openai/deployments/transcribe%20deployment/audio/transcriptions?api-version=2025-04-01-preview'],
      ['https://example.services.ai.azure.com/api/projects/prod/', 'https://example.services.ai.azure.com/openai/deployments/transcribe%20deployment/audio/transcriptions?api-version=2025-04-01-preview'],
    ] as const;

    for (const [endpoint, expected] of endpoints) {
      expect(azureDeploymentScopedOpenAIAudioTranscriptionUrl(endpoint, 'transcribe deployment')).toBe(expected);
    }
  });

  test('Foundry project endpoints split OpenAI v1, Anthropic, and resource-root surfaces', () => {
    const endpoint = 'https://example.services.ai.azure.com/api/projects/prod/openai/v1';

    expect(azureOpenAiV1Url(endpoint, '/responses')).toBe('https://example.services.ai.azure.com/api/projects/prod/openai/v1/responses');
    expect(azureOpenAiV1Url(endpoint, '/images/edits', 'api-version=preview')).toBe(
      'https://example.services.ai.azure.com/api/projects/prod/openai/v1/images/edits?api-version=preview',
    );
    expect(joinBaseAndPath(azureAnthropicBaseUrl(endpoint), '/v1/messages')).toBe(
      'https://example.services.ai.azure.com/anthropic/v1/messages',
    );
    expect(joinBaseAndPath(azureResourceRootUrl(endpoint), '/providers/microsoft/v1/systemone')).toBe(
      'https://example.services.ai.azure.com/providers/microsoft/v1/systemone',
    );
  });
});
