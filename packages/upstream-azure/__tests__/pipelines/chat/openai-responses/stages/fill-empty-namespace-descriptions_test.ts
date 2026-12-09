import { describe, expect, test } from 'vitest';

import { createFillEmptyNamespaceDescriptionsStage } from '../../../../../src/pipelines/chat/openai-responses/stages/fill-empty-namespace-descriptions.ts';
import { err, required } from '@floway-dev/pipeline';
import { runStepStageContract } from '@floway-dev/pipeline/testing';
import type {
  CanonicalOpenAIResponsesCompactPayload,
  CanonicalOpenAIResponsesPayload,
} from '@floway-dev/protocols/openai-responses';
import { upstreamOpSpaces } from '@floway-dev/upstream';
import { stubUpstreamServices } from '@floway-dev/upstream/testing';

describe('Azure OpenAI Responses empty namespace description stage', () => {
  test('fills empty namespace descriptions in top-level tools and additional_tools input without mutating input request', async () => {
    let forwarded: CanonicalOpenAIResponsesPayload | undefined;
    const stage = createFillEmptyNamespaceDescriptionsStage('openaiResponses');
    expect(stage.name).toBe('azure:openai-responses:fill-empty-namespace-descriptions');

    await runStepStageContract({
      space: upstreamOpSpaces.openaiResponses,
      stage,
      requestSpec: { payload: required },
      responseSpec: { 'http.head': required, response: required },
      childRequestSpec: { payload: required },
      childResponseSpec: { 'http.head': required, response: required },
      request: {
        payload: {
          model: 'gpt-prod',
          tools: [
            {
              type: 'namespace',
              name: 'top_ns',
              description: '',
              tools: [{ type: 'function', name: 'ping', description: 'Ping', parameters: { type: 'object', properties: {} } }],
            },
            {
              type: 'namespace',
              name: 'named_ns',
              description: 'Existing description',
              tools: [],
            },
          ],
          input: [{
            type: 'additional_tools',
            role: 'developer',
            tools: [{
              type: 'namespace',
              name: 'functions',
              description: '',
              tools: [{ type: 'function', name: 'lookup', description: 'Look up.', parameters: { type: 'object', properties: {} } }],
            }],
          }],
        },
      },
      services: stubUpstreamServices(),
      next: async req => {
        forwarded = req.payload;
        return { 'http.head': null, response: err({ source: 'local' as const, status: 400, body: { kind: 'none' as const } }) };
      },
    });

    expect(forwarded?.tools?.[0]).toMatchObject({
      type: 'namespace',
      name: 'top_ns',
      description: 'Tools in the top_ns namespace.',
    });
    expect(forwarded?.tools?.[1]).toMatchObject({
      type: 'namespace',
      name: 'named_ns',
      description: 'Existing description',
    });
    const firstInput = forwarded?.input[0];
    expect(firstInput?.type).toBe('additional_tools');
    if (firstInput?.type === 'additional_tools') {
      expect(firstInput.tools[0]).toMatchObject({
        type: 'namespace',
        name: 'functions',
        description: 'Tools in the functions namespace.',
      });
    }
  });

  test('fills empty namespace descriptions inside compact input items', async () => {
    let forwarded: CanonicalOpenAIResponsesCompactPayload | undefined;
    const stage = createFillEmptyNamespaceDescriptionsStage('openaiResponsesCompact');
    expect(stage.name).toBe('azure:openai-responses-compact:fill-empty-namespace-descriptions');

    await runStepStageContract({
      space: upstreamOpSpaces.openaiResponsesCompact,
      stage,
      requestSpec: { payload: required },
      responseSpec: { 'http.head': required, response: required },
      childRequestSpec: { payload: required },
      childResponseSpec: { 'http.head': required, response: required },
      request: {
        payload: {
          model: 'gpt-prod',
          input: [{
            type: 'tool_search_output',
            call_id: 'call_1',
            tools: [{
              type: 'namespace',
              name: 'search_ns',
              description: '',
              tools: [],
            }],
          }],
        },
      },
      services: stubUpstreamServices(),
      next: async req => {
        forwarded = req.payload;
        return { 'http.head': null, response: err({ source: 'local' as const, status: 400, body: { kind: 'none' as const } }) };
      },
    });

    const firstInput = forwarded?.input[0];
    expect(firstInput?.type).toBe('tool_search_output');
    if (firstInput?.type === 'tool_search_output') {
      expect(firstInput.tools[0]).toMatchObject({
        type: 'namespace',
        name: 'search_ns',
        description: 'Tools in the search_ns namespace.',
      });
    }
  });
});
