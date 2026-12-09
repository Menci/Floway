import { describe, expect, test } from 'vitest';

import { fillEmptyNamespaceDescriptions } from '../../../src/pipelines/lib/namespace-descriptions.ts';
import {
  toCompactPayloadShape,
  type CanonicalOpenAIResponsesPayload,
} from '@floway-dev/protocols/openai-responses';

describe('fillEmptyNamespaceDescriptions', () => {
  test('fills empty namespace descriptions in top-level tools and input items without mutating input', () => {
    const original: CanonicalOpenAIResponsesPayload = {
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
      input: [
        {
          type: 'additional_tools',
          role: 'developer',
          tools: [{
            type: 'namespace',
            name: 'functions',
            description: '',
            tools: [{ type: 'function', name: 'lookup', description: 'Look up.', parameters: { type: 'object', properties: {} } }],
          }],
        },
        {
          type: 'tool_search_output',
          call_id: 'call_1',
          tools: [{
            type: 'namespace',
            name: 'search_ns',
            description: '',
            tools: [],
          }],
        },
      ],
    };

    const filled = fillEmptyNamespaceDescriptions(original);

    expect(filled.tools?.[0]).toMatchObject({
      type: 'namespace',
      name: 'top_ns',
      description: 'Tools in the top_ns namespace.',
    });
    expect(filled.tools?.[1]).toMatchObject({
      type: 'namespace',
      name: 'named_ns',
      description: 'Existing description',
    });
    const additionalTools = filled.input[0];
    expect(additionalTools?.type).toBe('additional_tools');
    if (additionalTools?.type === 'additional_tools') {
      expect(additionalTools.tools[0]).toMatchObject({
        type: 'namespace',
        name: 'functions',
        description: 'Tools in the functions namespace.',
      });
    }
    const searchOutput = filled.input[1];
    expect(searchOutput?.type).toBe('tool_search_output');
    if (searchOutput?.type === 'tool_search_output') {
      expect(searchOutput.tools[0]).toMatchObject({
        type: 'namespace',
        name: 'search_ns',
        description: 'Tools in the search_ns namespace.',
      });
    }

    // Original payload remains unmutated.
    expect(original.tools?.[0]).toMatchObject({ description: '' });
    if (original.input[0]?.type === 'additional_tools') {
      expect(original.input[0].tools[0]).toMatchObject({ description: '' });
    }
  });

  test('composes with toCompactPayloadShape to keep filled input descriptions while stripping generate-only fields', () => {
    const payload: CanonicalOpenAIResponsesPayload = {
      tools: [{ type: 'namespace', name: 'top_ns', description: '', tools: [] }],
      temperature: 0.7,
      store: true,
      instructions: 'Be brief.',
      input: [{
        type: 'tool_search_output',
        call_id: 'call_1',
        tools: [{ type: 'namespace', name: 'search_ns', description: '', tools: [] }],
      }],
    };

    const compacted = toCompactPayloadShape(fillEmptyNamespaceDescriptions(payload));

    expect('tools' in compacted).toBe(false);
    expect('temperature' in compacted).toBe(false);
    expect('store' in compacted).toBe(false);
    expect(compacted.instructions).toBe('Be brief.');
    const firstInput = compacted.input[0];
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
