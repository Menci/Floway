import { test } from 'vitest';

import {
  collectOpenAIResponsesToolEntries,
  collectOpenAIResponsesTools,
  fillEmptyNamespaceDescriptions,
  mapOpenAIResponsesTools,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesTool,
} from '../../src/openai-responses/index.ts';
import { assertEquals } from '@floway-dev/test-utils';

const functionTool = {
  type: 'function' as const,
  name: 'lookup',
  description: 'Look up a record.',
  parameters: { type: 'object', properties: {} },
};

test('maps tools in every OpenAI Responses request container without mutating the source', () => {
  const payload: CanonicalOpenAIResponsesPayload = {
    tools: [{ type: 'namespace', name: 'top', description: '', tools: [functionTool] }],
    input: [
      {
        type: 'additional_tools',
        role: 'developer',
        tools: [{ type: 'namespace', name: 'functions', description: '', tools: [functionTool] }],
      },
      {
        type: 'tool_search_output',
        tools: [{ type: 'namespace', name: 'searched', description: '', tools: [functionTool] }],
      },
    ],
  };
  const fillDescription = (tool: OpenAIResponsesTool): OpenAIResponsesTool => tool.type === 'namespace'
    ? { ...tool, description: `Tools in the ${tool.name} namespace.` }
    : tool;

  assertEquals(mapOpenAIResponsesTools(payload, fillDescription), {
    tools: [{ type: 'namespace', name: 'top', description: 'Tools in the top namespace.', tools: [functionTool] }],
    input: [
      {
        type: 'additional_tools',
        role: 'developer',
        tools: [{ type: 'namespace', name: 'functions', description: 'Tools in the functions namespace.', tools: [functionTool] }],
      },
      {
        type: 'tool_search_output',
        tools: [{ type: 'namespace', name: 'searched', description: 'Tools in the searched namespace.', tools: [functionTool] }],
      },
    ],
  });
  assertEquals((payload.input[0] as { tools: Array<{ description: string }> }).tools[0]?.description, '');
});

test('collects declarations in top-level and input carrier order', () => {
  const payload: CanonicalOpenAIResponsesPayload = {
    tools: [{ type: 'web_search' }],
    input: [
      { type: 'additional_tools', role: 'developer', tools: [functionTool] },
      { type: 'tool_search_output', tools: [{ type: 'image_generation' }] },
    ],
  };

  assertEquals(collectOpenAIResponsesTools(payload).map(tool => tool.type), ['web_search', 'function', 'image_generation']);
  assertEquals(collectOpenAIResponsesToolEntries(payload).map(entry => entry.path), [
    'tools[0]', 'input[0].tools[0]', 'input[1].tools[0]',
  ]);
  assertEquals(collectOpenAIResponsesTools({ tools: [{ type: 'web_search' }] }).map(tool => tool.type), ['web_search']);
});

test('fillEmptyNamespaceDescriptions fills only empty namespace descriptions across containers without mutating source', () => {
  const describedNamespace = {
    type: 'namespace' as const,
    name: 'collaboration',
    description: 'Tools for spawning and managing sub-agents.',
    tools: [functionTool],
  };
  const payload: CanonicalOpenAIResponsesPayload = {
    tools: [
      { type: 'namespace', name: 'top', description: '', tools: [functionTool] },
      functionTool,
    ],
    input: [
      {
        type: 'additional_tools',
        role: 'developer',
        tools: [
          { type: 'namespace', name: 'functions', description: '', tools: [functionTool] },
          describedNamespace,
        ],
      },
      {
        type: 'tool_search_output',
        tools: [{ type: 'namespace', name: 'searched', description: '', tools: [functionTool] }],
      },
    ],
  };

  assertEquals(fillEmptyNamespaceDescriptions(payload), {
    tools: [
      { type: 'namespace', name: 'top', description: 'Tools in the top namespace.', tools: [functionTool] },
      functionTool,
    ],
    input: [
      {
        type: 'additional_tools',
        role: 'developer',
        tools: [
          { type: 'namespace', name: 'functions', description: 'Tools in the functions namespace.', tools: [functionTool] },
          describedNamespace,
        ],
      },
      {
        type: 'tool_search_output',
        tools: [{ type: 'namespace', name: 'searched', description: 'Tools in the searched namespace.', tools: [functionTool] }],
      },
    ],
  });
  assertEquals((payload.tools?.[0] as { description: string }).description, '');
  assertEquals((payload.input[0] as { tools: Array<{ description: string }> }).tools[0]?.description, '');
});
