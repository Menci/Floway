import { test } from 'vitest';

import { stripImageGeneration } from '../../../../../src/pipelines/chat/openai-responses/stages/strip-image-generation.ts';
import { inspectPipeline } from '../../../inspect.ts';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import { assert, assertEquals, stubUpstreamModel } from '@floway-dev/test-utils';

const runStrip = async (payload: CanonicalOpenAIResponsesPayload): Promise<CanonicalOpenAIResponsesPayload> => {
  const ctx = await inspectPipeline(
    'openaiResponses',
    h => h.space.compose('test.responsesStripImageGeneration', {
      entry: h.entry,
      exit: h.exit,
      stages: [h.verifyCanary, stripImageGeneration, h.injectCanary],
      ending: h.ending,
    }),
    {
      payload,
      model: stubUpstreamModel({ endpoints: { openaiResponses: {} } }),
    },
  );
  return ctx.payload;
};

test('forced image generation cannot expose a surviving input-carried client tool', async () => {
  const stripped = await runStrip({
    model: 'gpt-test',
    input: [{
      type: 'additional_tools',
      role: 'developer',
      tools: [
        { type: 'image_generation' },
        { type: 'function', name: 'lookup', parameters: {} },
      ],
    }],
    tool_choice: { type: 'image_generation' },
  });

  assertEquals(stripped.tool_choice, 'none');
  const item = stripped.input[0];
  assert(item?.type === 'additional_tools');
  assertEquals(item.tools, [{ type: 'function', name: 'lookup', parameters: {} }]);
});

test('preserves Copilot-accepted hosted and deferred tools while removing image_generation', async () => {
  const stripped = await runStrip({
    model: 'gpt-test',
    input: [{ type: 'message', role: 'user', content: 'search the web' }],
    tools: [
      {
        type: 'function',
        name: 'lookup',
        parameters: { type: 'object' },
        strict: false,
      },
      { type: 'web_search' },
      { type: 'tool_search', execution: 'client', description: 'y', parameters: {} },
      { type: 'namespace', name: 'ns', description: '', tools: [] },
      { type: 'image_generation', output_format: 'png' },
    ],
    tool_choice: 'auto',
  });

  assertEquals(stripped.tools?.map(tool => tool.type), ['function', 'web_search', 'tool_search', 'namespace']);
  assertEquals(stripped.tool_choice, 'auto');
});

test('removes filtered hosted selectors from allowed_tools without dropping client tools', async () => {
  const stripped = await runStrip({
    model: 'gpt-test',
    input: [{
      type: 'additional_tools',
      role: 'developer',
      tools: [
        { type: 'image_generation' },
        { type: 'function', name: 'lookup', parameters: {} },
      ],
    }],
    tool_choice: {
      type: 'allowed_tools',
      mode: 'required',
      tools: [{ type: 'image_generation' }, { type: 'function', name: 'lookup' }],
    },
  });

  assertEquals(stripped.tool_choice, {
    type: 'allowed_tools',
    mode: 'required',
    tools: [{ type: 'function', name: 'lookup' }],
  });
});

test('auto allowed_tools cannot expose tools excluded by the original selector', async () => {
  const stripped = await runStrip({
    model: 'gpt-test',
    input: [{
      type: 'additional_tools',
      role: 'developer',
      tools: [
        { type: 'image_generation' },
        { type: 'function', name: 'lookup', parameters: {} },
      ],
    }],
    tool_choice: { type: 'allowed_tools', mode: 'auto', tools: [{ type: 'image_generation' }] },
  });

  assertEquals(stripped.tool_choice, 'none');
  const item = stripped.input[0];
  assert(item?.type === 'additional_tools');
  assertEquals(item.tools, [{ type: 'function', name: 'lookup', parameters: {} }]);
});
