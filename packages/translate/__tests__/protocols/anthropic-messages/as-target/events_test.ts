import { expect, test } from 'vitest';

import type { AnthropicMessagesInputAssistantTurnState, AnthropicMessagesInputAssistantTurn } from '../../../../src/protocols/anthropic-messages/as-target/assistant-turn.ts';
import { readAnthropicMessagesEvents } from '../../../../src/protocols/anthropic-messages/as-target/events.ts';
import { appendEmittedField, collectEmittedFieldPlacements, createEmittedFieldState, createReferenceBuilder, type ReadFieldStates } from '../../../../src/round-trip/reference/reference-builder.ts';
import { referenceAssistantTurn } from '../../../../src/round-trip/reference/reference-selection.ts';
import { collectIR } from '../../../ir/output/helpers.ts';
import { fixtureEvents } from '../../fixtures.ts';
import type { AnthropicMessagesStreamEventEx } from '@floway-dev/protocols/anthropic-messages';

test('keeps native-shaped field state aligned through sparse block ordering and opaque slots', async () => {
  const ordinary = fixtureEvents('anthropic-messages', {});
  const start = ordinary.find(event => event.type === 'message_start');
  if (start === undefined) throw new Error('Fixture did not provide message_start');
  const end = ordinary.filter(event => event.type === 'message_delta' || event.type === 'message_stop');
  const events: AnthropicMessagesStreamEventEx[] = [
    start,
    { type: 'content_block_start', index: 7, content_block: { type: 'text', text: 'late', citations: [] } },
    { type: 'content_block_stop', index: 7 },
    { type: 'content_block_start', index: 4, content_block: { type: 'redacted_thinking', data: 'private' } },
    { type: 'content_block_stop', index: 4 },
    { type: 'content_block_start', index: 1, content_block: { type: 'text', text: 'early', citations: [] } },
    { type: 'content_block_stop', index: 1 },
    ...end,
  ];
  const builder = createReferenceBuilder();
  const content = createEmittedFieldState(builder, 'text');
  let captured: { turn: AnthropicMessagesInputAssistantTurn; state: AnthropicMessagesInputAssistantTurnState<ReadFieldStates> } | undefined;
  for await (const record of readAnthropicMessagesEvents((async function* () { yield* events; })(), {
    roundTrip: { builder, onAssistantTurn: (_choice, turn, state) => { captured = { turn, state }; } },
  })) {
    if (record.type === 'write' && record.kind === 'append' && record.path.at(-1) === 'text') appendEmittedField(builder, content, record.value, record.referencePieceIds);
  }
  if (captured === undefined) throw new Error('Native assistant turn was not collected');
  expect(captured.turn.content).toEqual([
    { type: 'text', text: 'early', citations: null },
    { type: 'redacted_thinking', data: 'private' },
    { type: 'text', text: 'late', citations: null },
  ]);
  expect(Object.hasOwn(captured.state.content ?? [], 1)).toBe(false);
  const result = await referenceAssistantTurn<'anthropicMessages'>(captured.turn, captured.state, builder, collectEmittedFieldPlacements('lateearly', content));
  expect(result.targetTurn.content).toMatchObject([
    { text: 'early' },
    { type: 'redacted_thinking', data: 'private' },
    { text: 'late' },
  ]);
  expect(result).not.toHaveProperty('referencedContentHashes');
});

test.each([false, true])('unwraps enveloped function output IR (initial input: %s)', async initialInput => {
  const events = fixtureEvents('anthropic-messages', {
    tools: [{ name: 'update', id: 'call_update', args: { arguments: { mode: 'delete', id: 'job-1' } } }],
  });
  const upstream = events.flatMap(event => {
    if (!initialInput) return [event];
    if (event.type === 'content_block_delta' && event.delta.type === 'input_json_delta') return [];
    if (event.type !== 'content_block_start' || event.content_block.type !== 'tool_use') return [event];
    return [{ ...event, content_block: { ...event.content_block, input: { arguments: { mode: 'delete', id: 'job-1' } } } }];
  });
  const builder = createReferenceBuilder();
  const result = await collectIR(readAnthropicMessagesEvents((async function* () { yield* upstream; })(), {
    envelopedFunctionToolNames: new Set(['update']),
    roundTrip: { builder, onAssistantTurn: () => {} },
  }));
  expect(result.choices[0]?.items).toContainEqual({
    type: 'function_call', call_id: 'call_update', name: 'update', arguments: '{"mode":"delete","id":"job-1"}',
  });
});
