import { expect, test } from 'vitest';

import type { IRInputRequestHeader } from '../../src/ir/input/types.ts';
import { type IRRecord } from '../../src/ir/output/records.ts';
import { consumeIRRecords } from '../../src/ir/output/stream.ts';
import { openaiChatCompletionsTargetProtocol } from '../../src/protocols/openai-chat-completions/as-target.ts';
import { createTestSidecarCodec } from '../round-trip/sidecar-codec.ts';
import { createRoundTripReaderCapture } from '../round-trip/test-helpers.ts';
import { iterate } from '../shared/iterables.ts';
import { doneFrame, eventFrame, type ProtocolFrame } from '@floway-dev/protocols/common';
import type { OpenAIChatCompletionsStreamEvent } from '@floway-dev/protocols/openai-chat-completions';

const request = (namespace: string | undefined): IRInputRequestHeader => {
  const grouped = namespace === undefined ? {} : { namespace };
  return {
    settings: { stream: true },
    tools: [{ type: 'function', ...grouped, name: 'edit', parameters: { type: 'object', properties: {} } }, { type: 'custom', ...grouped, name: 'edit' }],
  };
};

const expectOriginalCalls = async (records: AsyncIterable<IRRecord>, namespace: string | undefined): Promise<void> => {
  let completed = false;
  for await (const { record, collector } of consumeIRRecords(records)) {
    if (record.type !== 'finish') continue;
    completed = true;
    const items = collector.state.choices[0].items;
    expect(items).toMatchObject([
      { type: 'function_call', name: 'edit', arguments: '{}' },
      { type: 'custom_tool_call', name: 'edit', input: 'raw' },
    ]);
    for (const item of items) {
      if (namespace === undefined) expect(item).not.toHaveProperty('namespace');
      else expect(item).toHaveProperty('namespace', namespace);
    }
  }
  expect(completed).toBe(true);
};

test.each(['files'])('Chat restores callable names and kinds in namespace %s while retaining native aliases', async namespace => {
  const written = openaiChatCompletionsTargetProtocol.write(request(namespace), [], { sidecarCodec: createTestSidecarCodec() });
  const names = written.payload.tools?.flatMap(tool =>
    tool.type === 'function' ? [tool.function.name] : tool.type === 'custom' ? [tool.custom.name] : []);
  expect(names).toHaveLength(2);
  const [functionName, customName] = names!;
  expect(functionName).not.toBe(customName);
  const frames: ProtocolFrame<OpenAIChatCompletionsStreamEvent>[] = [eventFrame({
    id: 'chat', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{
      index: 0, delta: {
        role: 'assistant', tool_calls: [
          { index: 0, id: 'f', type: 'function', function: { name: functionName, arguments: '{}' } },
          { index: 1, id: 'c', type: 'custom', custom: { name: customName, input: 'raw' } },
        ],
      }, finish_reason: 'tool_calls',
    }],
  }), doneFrame()];
  const capture = createRoundTripReaderCapture<'openaiChatCompletions'>();
  await expectOriginalCalls(openaiChatCompletionsTargetProtocol.readEvents(iterate(frames), written.context, capture.roundTrip), namespace);
  expect(capture.turns.get(0)?.turn.tool_calls).toMatchObject([
    { type: 'function', function: { name: functionName } },
    { type: 'custom', custom: { name: customName } },
  ]);
});
