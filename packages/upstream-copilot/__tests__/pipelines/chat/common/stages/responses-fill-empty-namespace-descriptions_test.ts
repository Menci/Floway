import { test } from 'vitest';

import { createResponsesFillEmptyNamespaceDescriptions } from '../../../../../src/pipelines/chat/common/stages/responses-fill-empty-namespace-descriptions.ts';
import { inspectPipeline, type StageFixture } from '../../../inspect.ts';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import { assertEquals, stubUpstreamModel } from '@floway-dev/test-utils';

const fillEmptyNamespaceDescriptions = createResponsesFillEmptyNamespaceDescriptions<'openaiResponses'>(
  'copilot.openaiResponses.fillEmptyNamespaceDescriptions',
);

const invocation = (payload: CanonicalOpenAIResponsesPayload): StageFixture<'openaiResponses'> => ({
  payload,
  headers: new Headers(),
  model: stubUpstreamModel({ endpoints: { openaiResponses: {} } }),
});

test('fills Codex OpenAI Responses Lite namespace descriptions before Copilot dispatch', async () => {
  const describedNamespace = {
    type: 'namespace' as const,
    name: 'collaboration',
    description: 'Tools for spawning and managing sub-agents.',
    tools: [{ type: 'function' as const, name: 'spawn_agent', description: 'Spawn an agent.' }],
  };
  const fixture = invocation({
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
  });

  const ctx = await inspectPipeline(
    'openaiResponses',
    h => h.space.compose('test.fillEmptyNamespaceDescriptions', {
      entry: h.entry,
      exit: h.exit,
      stages: [h.verifyCanary, fillEmptyNamespaceDescriptions, h.injectCanary],
      ending: h.ending,
    }),
    fixture,
  );

  const [item] = ctx.payload.input;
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
