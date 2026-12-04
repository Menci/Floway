import { test } from 'vitest';

import { createFillEmptyNamespaceDescriptionsStage } from '../../../../src/pipelines/chat/openai-responses/stages/fill-empty-namespace-descriptions.ts';
import { runCopilotStage } from '../../stage-harness.ts';
import { assertEquals } from '@floway-dev/test-utils';

test('fills Codex OpenAI Responses Lite namespace descriptions before Copilot dispatch', async () => {
  const describedNamespace = {
    type: 'namespace' as const,
    name: 'collaboration',
    description: 'Tools for spawning and managing sub-agents.',
    tools: [{ type: 'function' as const, name: 'spawn_agent', description: 'Spawn an agent.' }],
  };

  const { forwardedPayload } = await runCopilotStage({
    op: 'openaiResponses',
    stage: createFillEmptyNamespaceDescriptionsStage('openaiResponses'),
    payload: {
      model: 'gpt-5.6-sol',
      input: [{
        type: 'additional_tools',
        role: 'developer',
        tools: [
          {
            type: 'namespace',
            name: 'functions',
            description: '',
            tools: [{ type: 'custom', name: 'exec', description: 'Execute code.' }],
          },
          describedNamespace,
        ],
      }],
    },
  });

  const [item] = forwardedPayload.input;
  if (item?.type !== 'additional_tools') throw new Error('expected additional_tools input');
  assertEquals(item.tools, [
    {
      type: 'namespace',
      name: 'functions',
      description: 'Tools in the functions namespace.',
      tools: [{ type: 'custom', name: 'exec', description: 'Execute code.' }],
    },
    describedNamespace,
  ]);
});
