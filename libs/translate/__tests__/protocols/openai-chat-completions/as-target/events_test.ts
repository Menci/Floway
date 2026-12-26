import { expect, test } from 'vitest';

import type { IRRecord } from '../../../../src/ir/output/records.ts';
import type { OpenAIChatCompletionsInputAssistantTurn } from '../../../../src/protocols/openai-chat-completions/as-target/assistant-turn.ts';
import { readOpenAIChatCompletionsEvents } from '../../../../src/protocols/openai-chat-completions/as-target/events.ts';
import type { RoundTripReader } from '../../../../src/round-trip/reader.ts';
import { appendEmittedField, collectEmittedFieldPlacements, createEmittedFieldState, createReferenceBuilder } from '../../../../src/round-trip/reference/reference-builder.ts';
import { referenceAssistantTurn } from '../../../../src/round-trip/reference/reference-selection.ts';
import { restoreAssistantTurn } from '../../../../src/round-trip/reference/restore.ts';
import { rawJsonNumber } from '@floway-dev/json-shared';
import { doneFrame, eventFrame } from '@floway-dev/protocols/common';
import type { OpenAIChatCompletionsStreamEvent, OpenAIChatCompletionsStreamEventEx } from '@floway-dev/protocols/openai-chat-completions';

const chunk = (choices: OpenAIChatCompletionsStreamEvent['choices']) => eventFrame<OpenAIChatCompletionsStreamEvent>({
  id: 'chatcmpl', object: 'chat.completion.chunk', created: 1, model: 'model', choices,
});

const drain = async (frames: ReturnType<typeof chunk>[]): Promise<Map<number, OpenAIChatCompletionsInputAssistantTurn>> => {
  const turns = new Map<number, OpenAIChatCompletionsInputAssistantTurn>();
  const roundTrip: RoundTripReader<'openaiChatCompletions'> = {
    builder: createReferenceBuilder(),
    onAssistantTurn: (choice, turn) => { turns.set(choice, turn); },
  };
  for await (const _record of readOpenAIChatCompletionsEvents((async function* () { yield* frames; yield doneFrame(); })(), { roundTrip })) {}
  return turns;
};

test('finalizes each Chat choice independently while another choice has partial audio', async () => {
  const turns = await drain([
    chunk([
      { index: 0, delta: { role: 'assistant', content: 'done' }, finish_reason: 'stop' },
      { index: 1, delta: { role: 'assistant', audio: { id: 'audio', data: 'YQ==' } }, finish_reason: null },
    ]),
    chunk([{ index: 1, delta: { audio: { transcript: 'a', expires_at: 10 } }, finish_reason: 'stop' }]),
  ]);

  expect(turns.get(0)).toMatchObject({ role: 'assistant', content: 'done' });
  expect(turns.get(1)).toMatchObject({ role: 'assistant', audio: { id: 'audio' } });
});

const traceTools = async (
  frames: ReturnType<typeof chunk>[],
  options: {
    prefix?: string;
    envelopedFunctionToolNames?: ReadonlySet<string>;
    originalToolNames?: ReadonlyMap<string, { readonly namespace: string; readonly name: string }>;
  } = {},
) => {
  const builder = createReferenceBuilder();
  const content = createEmittedFieldState(builder, 'text');
  let text = options.prefix ?? '';
  appendEmittedField(builder, content, text);
  let captured: Parameters<RoundTripReader<'openaiChatCompletions'>['onAssistantTurn']> | undefined;
  const appends: Extract<IRRecord, { type: 'write'; kind: 'append' }>[] = [];
  const assigns: Extract<IRRecord, { type: 'write'; kind: 'assign' }>[] = [];
  const roundTrip: RoundTripReader<'openaiChatCompletions'> = {
    builder,
    onAssistantTurn: (...args) => { captured = args; },
  };
  for await (const record of readOpenAIChatCompletionsEvents((async function* () { yield* frames; yield doneFrame(); })(), {
    roundTrip,
    ...(options.envelopedFunctionToolNames === undefined ? {} : { envelopedFunctionToolNames: options.envelopedFunctionToolNames }),
    ...(options.originalToolNames === undefined ? {} : { originalToolNames: options.originalToolNames }),
  })) {
    if (record.type === 'write' && record.kind === 'assign') assigns.push(record);
    if (record.type !== 'write' || record.kind !== 'append') continue;
    const field = record.path.at(-1);
    if (field !== 'arguments' && field !== 'input') continue;
    appends.push(record);
    appendEmittedField(builder, content, record.value, record.referencePieceIds);
    text += record.value;
  }
  if (captured === undefined) throw new Error('Native Chat turn was not collected');
  const [, turn, fieldState] = captured;
  const finalized = await referenceAssistantTurn(turn, fieldState, builder, collectEmittedFieldPlacements(text, content));
  const hydrated = await restoreAssistantTurn('openaiChatCompletions', [text], finalized.targetTurn, finalized.referencedContentHashes);
  expect(hydrated).toEqual({ ok: true, value: turn });
  return { turn, fieldState, appends, assigns, finalized };
};

test('keeps merged pre-name arguments in one output IR append with every original atom ID', async () => {
  const result = await traceTools([
    chunk([{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call', type: 'function', function: { arguments: '{"x":' } }] }, finish_reason: null }]),
    chunk([{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '1}' } }] }, finish_reason: null }]),
    chunk([{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: 'lookup' } }] }, finish_reason: 'tool_calls' }]),
  ], { prefix: 'p:' });

  expect(result.appends.map(record => ({ text: record.value, referencePieceIds: record.referencePieceIds }))).toEqual([{ text: '{"x":1}', referencePieceIds: [0, 1] }]);
  expect(result.fieldState).toMatchObject({ tool_calls: [{ function: { arguments: expect.any(Object) } }] });
  expect(result.finalized.targetTurn).toMatchObject({ tool_calls: [{ function: { arguments: '{"x":1}' } }] });
  expect(result.finalized).not.toHaveProperty('referencedContentHashes');
});

test('tracks native custom input and legacy function arguments in their own input fields', async () => {
  const custom = await traceTools([
    chunk([{ index: 0, delta: { tool_calls: [{ index: 0, id: 'custom', type: 'custom', custom: { name: 'freeform', input: 'ab' } }] }, finish_reason: null }]),
    chunk([{ index: 0, delta: { tool_calls: [{ index: 0, custom: { input: 'cd' } }] }, finish_reason: 'tool_calls' }]),
  ]);
  expect(custom.finalized.targetTurn).toMatchObject({ tool_calls: [{ type: 'custom', custom: { input: 'abcd' } }] });
  expect(custom.finalized).not.toHaveProperty('referencedContentHashes');

  const legacy = await traceTools([
    chunk([{ index: 0, delta: { function_call: { name: 'legacy', arguments: '{"x":1}' } }, finish_reason: 'function_call' }]),
  ]);
  expect(legacy.finalized.targetTurn).toMatchObject({ function_call: { arguments: '{"x":1}' } });
  expect(legacy.finalized).not.toHaveProperty('referencedContentHashes');
  expect(legacy.fieldState).not.toHaveProperty('tool_calls');
});

test('upgrades a native custom tool call when type and custom payload arrive after an id-only opening chunk', async () => {
  const result = await traceTools([
    chunk([{ index: 0, delta: { tool_calls: [{ index: 0, id: 'custom_late' }] }, finish_reason: null }]),
    chunk([{ index: 0, delta: { tool_calls: [{ index: 0, type: 'custom', custom: { name: 'freeform', input: 'he' } }] }, finish_reason: null }]),
    chunk([{ index: 0, delta: { tool_calls: [{ index: 0, custom: { input: 'llo' } }] }, finish_reason: 'tool_calls' }]),
  ]);
  expect(result.appends.map(record => [record.path.at(-1), record.value])).toEqual([['input', 'he'], ['input', 'llo']]);
  expect(result.finalized.targetTurn).toMatchObject({
    tool_calls: [{ id: 'custom_late', type: 'custom', custom: { name: 'freeform', input: 'hello' } }],
  });
});

test('buffers and unwraps enveloped function tool arguments across chunks and late names', async () => {
  const result = await traceTools([
    chunk([{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { arguments: '{"arguments":' } }] }, finish_reason: null }]),
    chunk([{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: 'submit', arguments: '{"a":' } }] }, finish_reason: null }]),
    chunk([{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"hello"}}' } }] }, finish_reason: 'tool_calls' }]),
  ], { envelopedFunctionToolNames: new Set(['submit']) });

  expect(result.appends.map(record => ({ text: record.value, referencePieceIds: record.referencePieceIds }))).toEqual([
    { text: '{"a":"hello"}', referencePieceIds: undefined },
  ]);
});

test('keeps the name of an open tool call when later fragments repeat an empty name', async () => {
  const result = await traceTools([
    chunk([{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_bash', type: 'function', function: { name: 'bash', arguments: '' } }] }, finish_reason: null }]),
    chunk([{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: '', arguments: '{"command"' } }] }, finish_reason: null }]),
    chunk([{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: '', arguments: ':"ls"}' } }] }, finish_reason: 'tool_calls' }]),
  ]);

  expect(result.assigns.filter(record => record.path.at(-1) === 'name').map(record => record.value)).not.toContain('');
  expect(result.finalized.targetTurn).toMatchObject({ tool_calls: [{ function: { name: 'bash', arguments: '{"command":"ls"}' } }] });
});

test('states the pair again when a grouped call renames after it opened', async () => {
  // The request sent `web__run` for the pair `web`/`run`; a later fragment
  // renames the call. Both writes have to state the pair, or the item ends with
  // a flat name beside the group's namespace.
  const originalToolNames = new Map([
    ['web__run', { namespace: 'web', name: 'run' }],
    ['web__fetch', { namespace: 'web', name: 'fetch' }],
  ]);
  const result = await traceTools([
    chunk([{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'web__run', arguments: '{"u":' } }] }, finish_reason: null }]),
    chunk([{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: 'web__fetch', arguments: '"x"}' } }] }, finish_reason: 'tool_calls' }]),
  ], { originalToolNames });

  const nameAssigns = result.assigns.filter(record => record.path.at(-1) === 'name').map(record => record.value);
  expect(nameAssigns).toEqual(['fetch']);
  expect(result.finalized.targetTurn).toMatchObject({
    tool_calls: [{ function: { name: 'web__fetch', arguments: '{"u":"x"}' } }],
  });
});

test('keeps choices open across empty-string finish_reason chunks and rejects streams that never emit a terminal finish_reason', async () => {
  const turns = await drain([
    chunk([{ index: 0, delta: { role: 'assistant', content: null }, finish_reason: '' }]),
    chunk([{ index: 0, delta: { content: 'hello ' }, finish_reason: '' }]),
    chunk([{ index: 0, delta: { content: 'world' }, finish_reason: '' }]),
    chunk([{ index: 0, delta: {}, finish_reason: 'stop' }]),
  ]);
  expect(turns.get(0)).toMatchObject({ role: 'assistant', content: 'hello world' });

  await expect(drain([
    chunk([{ index: 0, delta: { content: 'truncated' }, finish_reason: '' }]),
  ])).rejects.toThrow('ChatCompletions choice 0 ended without finish_reason');
});

test('preserves string-valued SSE error messages and ignores empty or null error fields', async () => {
  const collectRecords = async (streamFrames: ReturnType<typeof eventFrame<OpenAIChatCompletionsStreamEventEx>>[]) => {
    const records: IRRecord[] = [];
    const roundTrip: RoundTripReader<'openaiChatCompletions'> = {
      builder: createReferenceBuilder(),
      onAssistantTurn: () => {},
    };
    for await (const record of readOpenAIChatCompletionsEvents((async function* () { yield* streamFrames; yield doneFrame(); })(), { roundTrip })) {
      records.push(record);
    }
    return records;
  };

  const errorRecords = await collectRecords([
    eventFrame<OpenAIChatCompletionsStreamEventEx>({ error: 'rate limit' }),
  ]);
  expect(errorRecords).toEqual([{ type: 'error', error: { message: 'rate limit' } }]);

  const okTurns = await drain([
    eventFrame({ id: 'chatcmpl', object: 'chat.completion.chunk', created: 1, model: 'model', choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }], error: null } as unknown as OpenAIChatCompletionsStreamEvent),
    eventFrame({ id: 'chatcmpl', object: 'chat.completion.chunk', created: 1, model: 'model', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], error: '' } as unknown as OpenAIChatCompletionsStreamEvent),
  ]);
  expect(okTurns.get(0)).toMatchObject({ role: 'assistant', content: 'ok' });
});

test('normalizes RawJsonNumber choice and tool call indices when streaming Chat Completions', async () => {
  const turns = await drain([
    chunk([{ index: rawJsonNumber('0.0'), delta: { role: 'assistant', content: 'hi' }, finish_reason: null }]),
    chunk([{ index: rawJsonNumber('0.0'), delta: {}, finish_reason: 'stop' }]),
  ]);
  expect(turns.get(0)).toMatchObject({ role: 'assistant', content: 'hi' });
});
