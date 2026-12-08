import { test } from 'vitest';

import { TranslateInputException } from '../../../src/shared/input-error.ts';
import { buildTargetPayloadFor, pairs } from '../../composition/helpers.ts';
import { createTestSidecarCodec } from '../../round-trip/sidecar-codec.ts';
import type { OpenAIResponsesTool, OpenAIResponsesRequestPayloadEx } from '@floway-dev/protocols/openai-responses';
import { assertEquals, assertRejects } from '@floway-dev/test-utils';

const minimalPayload = {
  model: 'claude-test',
  input: [{ type: 'message' as const, role: 'user' as const, content: 'hi' }],
  instructions: null,
  temperature: null,
  top_p: null,
  max_output_tokens: 256,
  tools: null,
  tool_choice: 'auto' as const,
  metadata: null,
  stream: null,
  store: false,
  parallel_tool_calls: true,
};

const buildWithTestSidecar = async (
  payload: OpenAIResponsesRequestPayloadEx,
  options: { fallbackMaxOutputTokens?: number } = {},
) => {
  const streamed = { ...payload, stream: true };
  const built = await buildTargetPayloadFor(pairs.responsesToMessages[0], pairs.responsesToMessages[1], streamed, { sidecarCodec: createTestSidecarCodec(), ...options });
  return { target: built };
};

test('top-level instructions stay separate from leading historical role messages', async () => {
  const result = await buildWithTestSidecar({
    ...minimalPayload,
    instructions: 'base',
    input: [
      { type: 'message', role: 'system', content: 'rule' },
      { type: 'message', role: 'developer', content: 'dev' },
      { type: 'message', role: 'user', content: 'question' },
    ],
  });
  assertEquals(result.target.system, [{ type: 'text', text: 'base', cache_control: { type: 'ephemeral' } }]);
  assertEquals(result.target.messages, [
    { role: 'system', content: [{ type: 'text', text: 'rule' }] },
    { role: 'system', content: [{ type: 'text', text: 'dev' }] },
    { role: 'user', content: [{ type: 'text', text: 'question', cache_control: { type: 'ephemeral' } }] },
  ]);
});

test('buildTargetPayload wires OpenAI Responses tooling guards', async () => {
  await assertRejects(
    () => buildWithTestSidecar({
      ...minimalPayload,
      input: [{ type: 'function_call_output', call_id: 'call_1', output: 'ok', caller: { type: 'program', caller_id: 'call_prog_1' } }],
    }),
    TranslateInputException,
  );
  await assertRejects(
    () => buildWithTestSidecar({ ...minimalPayload, tools: [{ type: 'programmatic_tool_calling' }] }),
    TranslateInputException,
  );
});

test.each([
  { name: 'file_id', part: { type: 'input_file' as const, file_id: 'file_1' }, source: { type: 'file', file_id: 'file_1' } },
  { name: 'file_url', part: { type: 'input_file' as const, file_url: 'https://example.com/a.pdf' }, source: { type: 'url', url: 'https://example.com/a.pdf' } },
  { name: 'file_data data URL', part: { type: 'input_file' as const, file_data: 'data:application/pdf;base64,JVBERi0=' }, source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0=' } },
])('buildTargetPayload maps input_file $name to a Messages document', async ({ part, source }) => {
  const result = await buildWithTestSidecar({
    ...minimalPayload,
    input: [{ type: 'message', role: 'user', content: [part] }],
  });
  assertEquals(result.target.messages.at(-1), { role: 'user', content: [{ type: 'document', source }] });
});

test('buildTargetPayload passes file_id-only images through in function_call_output', async () => {
  const result = await buildWithTestSidecar({
    ...minimalPayload,
    input: [
      { type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_1', output: [{ type: 'input_image', file_id: 'file_1', detail: 'auto' }] },
    ],
  });
  assertEquals(result.target.messages, [
    { role: 'assistant', content: [{ type: 'tool_use', id: 'call_1', name: 'lookup', input: {} }] },
    {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'call_1', content: [{ type: 'image', source: { type: 'file', file_id: 'file_1' } }], cache_control: { type: 'ephemeral' } }],
    },
  ]);
});

test('buildTargetPayload uses fallbackMaxOutputTokens over the gateway const when the source omitted max_output_tokens', async () => {
  const result = await buildWithTestSidecar(
    {
      model: 'claude-test',
      input: [{ type: 'message', role: 'user', content: 'hi' }],
      instructions: null,
      temperature: null,
      top_p: null,
      max_output_tokens: null,
      tools: null,
      tool_choice: 'auto',
      metadata: null,
      stream: null,
      store: false,
      parallel_tool_calls: true,
    },
    { fallbackMaxOutputTokens: 4096 },
  );

  assertEquals(result.target.max_tokens, 4096);
});

test('buildTargetPayload wraps custom tools as single-string function tools and records their names', async () => {
  const result = await buildWithTestSidecar({
    model: 'claude-test',
    input: 'hi',
    instructions: null,
    temperature: null,
    top_p: null,
    max_output_tokens: 256,
    tools: [
      {
        type: 'custom',
        name: 'apply_patch',
        description: 'apply a patch',
        format: { type: 'grammar', syntax: 'lark', definition: 'start: "ok"' },
      },
    ],
    tool_choice: { type: 'custom', name: 'apply_patch' },
    metadata: null,
    stream: null,
    store: false,
    parallel_tool_calls: true,
  });

  assertEquals(result.target.tools, [
    {
      type: 'custom',
      name: 'apply_patch',
      description: 'apply a patch',
      input_schema: {
        type: 'object',
        additionalProperties: false,
        required: ['input'],
        properties: {
          input: {
            type: 'string',
            description: 'Lark grammar: start: "ok"',
          },
        },
      },
      // Single (only) function-tool entry receives the breakpoint as the last
      // function tool; applyLastToolCacheBreakpoint walks right-to-left.
      cache_control: { type: 'ephemeral' },
    },
  ]);
  assertEquals(result.target.tool_choice, { type: 'tool', name: 'apply_patch', disable_parallel_tool_use: false });
});

test.each([
  { name: 'text array', output: [{ type: 'input_text' as const, text: 'first\n' }, { type: 'input_text' as const, text: 'second' }], expected: [{ type: 'text', text: 'first\n' }, { type: 'text', text: 'second' }] },
  { name: 'empty array', output: [], expected: '' },
])('buildTargetPayload projects custom_tool_call history with $name output into wrapped tool_use shape', async ({ output, expected }) => {
  const result = await buildWithTestSidecar({
    model: 'claude-test',
    input: [
      { type: 'message', role: 'user', content: 'apply this patch' },
      {
        type: 'custom_tool_call',
        call_id: 'call_1',
        name: 'apply_patch',
        input: '*** Begin Patch\n*** End Patch',
      },
      {
        type: 'custom_tool_call_output',
        call_id: 'call_1',
        output,
      },
    ],
    instructions: null,
    temperature: null,
    top_p: null,
    max_output_tokens: 256,
    tools: [{ type: 'custom', name: 'apply_patch' }],
    tool_choice: 'auto',
    metadata: null,
    stream: null,
    store: false,
    parallel_tool_calls: true,
  });

  assertEquals(result.target.messages[1], {
    role: 'assistant',
    content: [
      {
        type: 'tool_use',
        id: 'call_1',
        name: 'apply_patch',
        input: { input: '*** Begin Patch\n*** End Patch' },
      },
    ],
  });
  assertEquals(result.target.messages[2], {
    role: 'user',
    content: [
      {
        type: 'tool_result',
        tool_use_id: 'call_1',
        content: expected,
        // Last block of the last message — cache_control attached by
        // applyLastMessageCacheBreakpoint.
        cache_control: { type: 'ephemeral' },
      },
    ],
  });
});

test('buildTargetPayload flattens namespace functions collision-safely and maps replay history', async () => {
  const namespaceTool: OpenAIResponsesTool = {
    type: 'namespace',
    name: 'web',
    description: 'Web tools.',
    tools: [{
      type: 'function',
      name: 'run',
      description: 'Access the web.',
      parameters: { type: 'object', properties: { search_query: { type: 'array' } } },
      strict: false,
    }],
  };
  const payload: OpenAIResponsesRequestPayloadEx = {
    ...minimalPayload,
    input: [
      { type: 'message', role: 'user', content: 'search' },
      { type: 'function_call', call_id: 'call_web', namespace: 'web', name: 'run', arguments: '{"search_query":[]}', status: 'completed' },
    ],
    tools: [
      { type: 'function', name: 'web_run', parameters: { type: 'object' }, strict: false },
      namespaceTool,
    ],
    tool_choice: { type: 'function', name: 'web.run' },
  };
  const result = await buildWithTestSidecar(payload);

  // A grouped declaration and the flat one it would collide with both reach
  // this wire, so the group's spelling has to avoid the name already in use.
  assertEquals(result.target.tools?.map(tool => 'name' in tool ? tool.name : undefined), ['web_run', 'web_run_2']);
  assertEquals(result.target.tools, [
    {
      type: 'custom',
      name: 'web_run',
      input_schema: { type: 'object' },
      strict: false,
    },
    {
      type: 'custom',
      name: 'web_run_2',
      description: 'Web tools.\n\nAccess the web.',
      input_schema: { type: 'object', properties: { search_query: { type: 'array' } } },
      strict: false,
      cache_control: { type: 'ephemeral' },
    },
  ]);
  assertEquals(result.target.messages[1], {
    role: 'assistant',
    content: [{
      type: 'tool_use',
      id: 'call_web',
      name: 'web_run_2',
      input: { search_query: [] },
      cache_control: { type: 'ephemeral' },
    }],
  });
  assertEquals(result.target.tool_choice, { type: 'tool', name: 'web_run_2', disable_parallel_tool_use: false });
});

test('buildTargetPayload envelopes root unions after name allocation and wraps replay history', async () => {
  const schema = {
    type: 'object',
    oneOf: [{ $ref: '#/$defs/view' }, { $ref: '#/$defs/delete' }],
    $defs: {
      view: { type: 'object', properties: { mode: { const: 'view' } }, required: ['mode'] },
      delete: { type: 'object', properties: { mode: { const: 'delete' } }, required: ['mode'] },
    },
  };
  const result = await buildWithTestSidecar({
    ...minimalPayload,
    input: [{ type: 'function_call', call_id: 'call_update', namespace: 'app', name: 'update', arguments: '{"mode":"delete"}', status: 'completed' }],
    tools: [{ type: 'namespace', name: 'app', description: '', tools: [{ type: 'function', name: 'update', parameters: schema, strict: true }] }],
  });

  assertEquals(result.target.tools?.[0], {
    type: 'custom', name: 'app_update', strict: true,
    input_schema: {
      type: 'object',
      properties: { arguments: { $defs: schema.$defs, oneOf: [{ $ref: '#/properties/arguments/$defs/view' }, { $ref: '#/properties/arguments/$defs/delete' }] } },
      required: ['arguments'],
      additionalProperties: false,
    },
    cache_control: { type: 'ephemeral' },
  });
  assertEquals(result.target.messages[0], {
    role: 'assistant',
    content: [{ type: 'tool_use', id: 'call_update', name: 'app_update', input: { arguments: { mode: 'delete' } }, cache_control: { type: 'ephemeral' } }],
  });
});

test('buildTargetPayload rejects root unions with dynamic recursive references', async () => {
  await assertRejects(
    () => buildWithTestSidecar({
      ...minimalPayload,
      tools: [{
        type: 'function', name: 'recursive',
        parameters: { type: 'object', $recursiveAnchor: true, oneOf: [{ type: 'object' }], properties: { child: { $recursiveRef: '#' } } },
      }],
    }),
    TranslateInputException,
    'Cannot translate a tool schema with a root combinator and dynamic recursive references.',
  );
});

test('buildTargetPayload maps incomplete function output to an Anthropic tool error', async () => {
  const result = await buildWithTestSidecar({
    ...minimalPayload,
    input: [
      { type: 'function_call', call_id: 'call_exec', name: 'exec', arguments: '{}', status: 'completed' },
      { type: 'function_call_output', call_id: 'call_exec', status: 'incomplete', output: 'failed' },
    ],
  });

  assertEquals(result.target.messages[1], {
    role: 'user',
    content: [{
      type: 'tool_result', tool_use_id: 'call_exec', content: 'failed', is_error: true,
      cache_control: { type: 'ephemeral' },
    }],
  });
});

test('keeps an empty assistant message as the turn that separates two client runs', async () => {
  // Dropping it would leave two adjacent user messages, which this wire merges
  // into one turn, losing the boundary the client stated.
  const result = await buildWithTestSidecar({
    model: 'gpt-test',
    input: [
      { type: 'message', role: 'user', content: 'one' },
      { type: 'message', role: 'assistant', content: [] },
      { type: 'message', role: 'user', content: 'two' },
    ],
  });
  assertEquals(result.target.messages.map(message => message.role), ['user', 'assistant', 'user']);
});

test('keeps parallel tool results in the immediately following user message when developer and user messages interleave', async () => {
  const interleavedDeveloper = await buildWithTestSidecar({
    ...minimalPayload,
    input: [
      { type: 'message', role: 'user', content: 'Inspect' },
      { type: 'function_call', call_id: 'call_1', name: 'view_image', arguments: '{}' },
      { type: 'function_call', call_id: 'call_2', name: 'stat', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_1', output: [{ type: 'input_image', image_url: 'data:image/png;base64,AAAA' }] },
      { type: 'message', role: 'developer', content: '<image_resize_notice>resized</image_resize_notice>' },
      { type: 'function_call_output', call_id: 'call_2', output: 'ok' },
    ],
  });
  assertEquals(interleavedDeveloper.target.messages, [
    { role: 'user', content: 'Inspect' },
    {
      role: 'assistant',
      content: [
        { type: 'tool_use', id: 'call_1', name: 'view_image', input: {} },
        { type: 'tool_use', id: 'call_2', name: 'stat', input: {} },
      ],
    },
    {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'call_1', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }] },
        { type: 'tool_result', tool_use_id: 'call_2', content: 'ok' },
      ],
    },
    {
      role: 'system',
      content: [{ type: 'text', text: '<image_resize_notice>resized</image_resize_notice>', cache_control: { type: 'ephemeral' } }],
    },
  ]);

  const mixedUserAndDeveloper = await buildWithTestSidecar({
    ...minimalPayload,
    input: [
      { type: 'function_call', call_id: 'c1', name: 'f1', arguments: '{}' },
      { type: 'function_call', call_id: 'c2', name: 'f2', arguments: '{}' },
      { type: 'function_call_output', call_id: 'c1', output: 'r1' },
      { type: 'message', role: 'user', content: 'A' },
      { type: 'message', role: 'developer', content: 'note' },
      { type: 'function_call_output', call_id: 'c2', output: 'r2' },
      { type: 'message', role: 'user', content: 'B' },
    ],
  });
  assertEquals(mixedUserAndDeveloper.target.messages, [
    {
      role: 'assistant',
      content: [
        { type: 'tool_use', id: 'c1', name: 'f1', input: {} },
        { type: 'tool_use', id: 'c2', name: 'f2', input: {} },
      ],
    },
    {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'c1', content: 'r1' },
        { type: 'tool_result', tool_use_id: 'c2', content: 'r2' },
        { type: 'text', text: 'A' },
      ],
    },
    { role: 'system', content: [{ type: 'text', text: 'note' }] },
    { role: 'user', content: [{ type: 'text', text: 'B', cache_control: { type: 'ephemeral' } }] },
  ]);

  const leadingDeveloperBeforeResult = await buildWithTestSidecar({
    ...minimalPayload,
    input: [
      { type: 'function_call', call_id: 'c1', name: 'f1', arguments: '{}' },
      { type: 'message', role: 'developer', content: 'note' },
      { type: 'function_call_output', call_id: 'c1', output: 'r1' },
      { type: 'message', role: 'user', content: 'B' },
    ],
  });
  assertEquals(leadingDeveloperBeforeResult.target.messages, [
    { role: 'assistant', content: [{ type: 'tool_use', id: 'c1', name: 'f1', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'r1' }] },
    { role: 'system', content: [{ type: 'text', text: 'note' }] },
    { role: 'user', content: [{ type: 'text', text: 'B', cache_control: { type: 'ephemeral' } }] },
  ]);
});
