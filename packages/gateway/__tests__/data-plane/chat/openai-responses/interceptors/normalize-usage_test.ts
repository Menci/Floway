import { test } from 'vitest';

import { withUsageNormalized } from '../../../../../src/data-plane/chat/openai-responses/interceptors/normalize-usage.ts';
import type { OpenAIResponsesInvocation } from '../../../../../src/data-plane/chat/openai-responses/interceptors/types.ts';
import { mockChatGatewayCtx } from '../../../../test-utils/gateway-ctx.ts';
import { eventFrame, type ProtocolFrame } from '@floway-dev/protocols/common';
import type { OpenAIResponsesResultEx, OpenAIResponsesStreamEventEx } from '@floway-dev/protocols/openai-responses';
import { assertEquals, stubModelCandidate, testTelemetryModelIdentity } from '@floway-dev/test-utils';
import { type ExecuteResult, eventResult, type FlagId } from '@floway-dev/upstream';

const stubCtx = mockChatGatewayCtx();

const invocation = (
  enabledFlags: ReadonlySet<FlagId> = new Set(['usage-exclusive-cached-tokens']),
  targetApi: OpenAIResponsesInvocation['targetApi'] = 'openaiResponses',
): OpenAIResponsesInvocation => ({
  payload: { model: 'test-model', input: [{ type: 'message', role: 'user', content: 'hi' }] },
  candidate: stubModelCandidate({ enabledFlags }),
  targetApi,
  headers: new Headers(),
  action: 'generate',
});

// Same accounting as the Charm Hyper OpenAI Chat Completions capture, in OpenAI Responses
// field names: 479 + 13312 + 373 = 14164, so total_tokens witnesses it.
const exclusiveUsage = (): NonNullable<OpenAIResponsesResultEx['usage']> => ({
  input_tokens: 479,
  output_tokens: 373,
  total_tokens: 14164,
  input_tokens_details: { cached_tokens: 13312 },
});

const completedEvent = (usage: NonNullable<OpenAIResponsesResultEx['usage']>): OpenAIResponsesStreamEventEx => ({
  type: 'response.completed',
  sequence_number: 0,
  response: {
    id: 'resp_test',
    object: 'response',
    model: 'test-model',
    status: 'completed',
    output: [],
    error: null,
    incomplete_details: null,
    usage,
  },
});

const run = async (ctx: OpenAIResponsesInvocation, usage: Record<string, unknown>): Promise<OpenAIResponsesResultEx> => {
  const result: ExecuteResult<ProtocolFrame<OpenAIResponsesStreamEventEx>> = await withUsageNormalized(ctx, stubCtx, () =>
    Promise.resolve(eventResult(
      (async function* () {
        yield eventFrame(completedEvent(usage as unknown as NonNullable<OpenAIResponsesResultEx['usage']>));
      })(),
      testTelemetryModelIdentity,
    )));
  if (result.type !== 'events') throw new Error('expected events result');
  const frames: ProtocolFrame<OpenAIResponsesStreamEventEx>[] = [];
  for await (const frame of result.events) frames.push(frame);
  assertEquals(frames.length, 1);
  const frame = frames[0];
  if (frame.type !== 'event') throw new Error('expected event frame');
  if (!('response' in frame.event)) throw new Error('expected a response-carrying event');
  return frame.event.response;
};

const exclusiveUsageWithoutTotal = (): Record<string, unknown> => {
  const { total_tokens: _withheld, ...rest } = exclusiveUsage();
  return rest;
};

test('canonicalizes input_tokens_details.cache_creation_input_tokens into cache_write_tokens', async () => {
  const response = await run(invocation(new Set()), {
    input_tokens: 100,
    output_tokens: 10,
    total_tokens: 110,
    input_tokens_details: { cached_tokens: 20, cache_creation_input_tokens: 30 },
  });
  const details = response.usage?.input_tokens_details as unknown as Record<string, unknown>;
  assertEquals(details, { cached_tokens: 20, cache_write_tokens: 30 });
  assertEquals('cache_creation_input_tokens' in details, false);
});

test('folds cache writes back as well', async () => {
  const response = await run(invocation(), {
    input_tokens: 100,
    output_tokens: 10,
    input_tokens_details: { cached_tokens: 120, cache_write_tokens: 80 },
  });
  assertEquals(response.usage?.input_tokens, 300);
});

test('stands down entirely when the wire it speaks about is elsewhere', async () => {
  const response = await run(invocation(undefined, 'openaiChatCompletions'), exclusiveUsageWithoutTotal());
  assertEquals(response.usage?.input_tokens, 479);
});
