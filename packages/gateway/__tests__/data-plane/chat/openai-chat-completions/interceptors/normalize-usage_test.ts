import { test } from 'vitest';

import { withUsageNormalized } from '../../../../../src/data-plane/chat/openai-chat-completions/interceptors/normalize-usage.ts';
import type { OpenAIChatCompletionsInvocation } from '../../../../../src/data-plane/chat/openai-chat-completions/interceptors/types.ts';
import { mockChatGatewayCtx } from '../../../../test-utils/gateway-ctx.ts';
import { eventFrame, type ProtocolFrame } from '@floway-dev/protocols/common';
import type { OpenAIChatCompletionsUsageEx, OpenAIChatCompletionsPayloadEx, OpenAIChatCompletionsStreamEvent } from '@floway-dev/protocols/openai-chat-completions';
import { assertEquals, stubModelCandidate, testTelemetryModelIdentity } from '@floway-dev/test-utils';
import { type ExecuteResult, eventResult, type FlagId } from '@floway-dev/upstream';

const stubCtx = mockChatGatewayCtx();

const invocation = (
  options: {
    payload?: OpenAIChatCompletionsPayloadEx;
    enabledFlags?: ReadonlySet<FlagId>;
    targetApi?: OpenAIChatCompletionsInvocation['targetApi'];
  } = {},
): OpenAIChatCompletionsInvocation => ({
  payload: options.payload ?? { model: 'test-model', messages: [] },
  candidate: stubModelCandidate({ enabledFlags: options.enabledFlags ?? new Set() }),
  targetApi: options.targetApi ?? 'openaiChatCompletions',
  headers: new Headers(),
});

const collectFrames = async (result: ExecuteResult<ProtocolFrame<OpenAIChatCompletionsStreamEvent>>): Promise<ProtocolFrame<OpenAIChatCompletionsStreamEvent>[]> => {
  if (result.type !== 'events') throw new Error('expected events result');
  const out: ProtocolFrame<OpenAIChatCompletionsStreamEvent>[] = [];
  for await (const frame of result.events) out.push(frame);
  return out;
};

const runWithFrames = async (
  ctx: OpenAIChatCompletionsInvocation,
  ...frames: ProtocolFrame<OpenAIChatCompletionsStreamEvent>[]
): Promise<ProtocolFrame<OpenAIChatCompletionsStreamEvent>[]> => {
  const result = await withUsageNormalized(ctx, stubCtx, () =>
    Promise.resolve(
      eventResult(
        (async function* () {
          for (const frame of frames) yield frame;
        })(),
        testTelemetryModelIdentity,
      ),
    ));
  return await collectFrames(result);
};

const usageChunk = (usage: Record<string, unknown>, choices: OpenAIChatCompletionsStreamEvent['choices'] = []): OpenAIChatCompletionsStreamEvent => ({
  id: 'chatcmpl_1',
  object: 'chat.completion.chunk',
  created: 1,
  model: 'gpt-test',
  choices,
  usage: usage as unknown as NonNullable<OpenAIChatCompletionsStreamEvent['usage']>,
});

const usageRecord = (usage: OpenAIChatCompletionsUsageEx): Record<string, unknown> => usage as unknown as Record<string, unknown>;

test('relocates usage from a non-empty choices chunk onto a synthesized carrier', async () => {
  const frames = await runWithFrames(
    invocation(),
    eventFrame(usageChunk(
      {
        prompt_tokens: 100,
        completion_tokens: 20,
        total_tokens: 120,
        prompt_tokens_details: { cached_tokens: 70 },
      },
      [{ index: 0, delta: {}, finish_reason: 'stop' }],
    )),
  );

  assertEquals(frames.length, 2);

  const first = frames[0];
  if (first.type !== 'event') throw new Error('expected event frame');
  assertEquals(first.event.choices, [{ index: 0, delta: {}, finish_reason: 'stop' }]);
  assertEquals(first.event.usage, undefined);

  const carrier = frames[1];
  if (carrier.type !== 'event') throw new Error('expected event frame');
  assertEquals(carrier.event.id, 'chatcmpl_1');
  assertEquals(carrier.event.model, 'gpt-test');
  assertEquals(carrier.event.choices, []);
  const usage = usageRecord(carrier.event.usage!);
  assertEquals(usage.prompt_tokens, 100);
  assertEquals(usage.prompt_tokens_details, { cached_tokens: 70 });
});

test('rewrites DeepSeek prompt_cache_hit_tokens/prompt_cache_miss_tokens into prompt_tokens_details.cached_tokens', async () => {
  const frames = await runWithFrames(
    invocation(),
    eventFrame(usageChunk({
      prompt_tokens: 100,
      completion_tokens: 20,
      total_tokens: 120,
      prompt_cache_hit_tokens: 70,
      prompt_cache_miss_tokens: 30,
      prompt_tokens_details: { upstream_metric: 'preserved' },
    })),
  );

  assertEquals(frames.length, 1);
  const frame = frames[0];
  if (frame.type !== 'event') throw new Error('expected event frame');
  const usage = usageRecord(frame.event.usage!);
  assertEquals(usage.prompt_tokens, 100);
  assertEquals(usage.prompt_tokens_details, { upstream_metric: 'preserved', cached_tokens: 70 });
  assertEquals('prompt_cache_hit_tokens' in usage, false);
  assertEquals('prompt_cache_miss_tokens' in usage, false);
});

test('rewrites flat cached_tokens into prompt_tokens_details.cached_tokens', async () => {
  const frames = await runWithFrames(
    invocation(),
    eventFrame(usageChunk({
      prompt_tokens: 100,
      completion_tokens: 20,
      total_tokens: 120,
      cached_tokens: 50,
      prompt_tokens_details: { upstream_metric: 'preserved' },
    })),
  );

  assertEquals(frames.length, 1);
  const frame = frames[0];
  if (frame.type !== 'event') throw new Error('expected event frame');
  const usage = usageRecord(frame.event.usage!);
  assertEquals(usage.prompt_tokens_details, { upstream_metric: 'preserved', cached_tokens: 50 });
  assertEquals('cached_tokens' in usage, false);
});

test('rewrites flat reasoning_tokens into completion_tokens_details.reasoning_tokens', async () => {
  const frames = await runWithFrames(
    invocation(),
    eventFrame(usageChunk(
      {
        prompt_tokens: 96,
        completion_tokens: 45,
        total_tokens: 141,
        prompt_tokens_details: { cached_tokens: 0 },
        reasoning_tokens: 26,
      },
      [{ index: 0, delta: {}, finish_reason: 'stop' }],
    )),
  );

  assertEquals(frames.length, 2);
  const carrier = frames[1];
  if (carrier.type !== 'event') throw new Error('expected event frame');
  const usage = usageRecord(carrier.event.usage!);
  assertEquals(usage.completion_tokens_details, { reasoning_tokens: 26 });
  assertEquals('reasoning_tokens' in usage, false);
});

test('preserves canonical completion_tokens_details.reasoning_tokens when both nested and flat fields appear', async () => {
  const frames = await runWithFrames(
    invocation(),
    eventFrame(usageChunk({
      prompt_tokens: 96,
      completion_tokens: 45,
      total_tokens: 141,
      reasoning_tokens: 99,
      completion_tokens_details: { reasoning_tokens: 26, audio_tokens: 0 },
    })),
  );

  const frame = frames[0];
  if (frame.type !== 'event') throw new Error('expected event frame');
  const usage = usageRecord(frame.event.usage!);
  assertEquals(usage.completion_tokens_details, { reasoning_tokens: 26, audio_tokens: 0 });
  assertEquals('reasoning_tokens' in usage, false);
});

// Verbatim from a Charm Hyper kimi-k3 turn: 479 + 13312 + 373 = 14164, so
// `prompt_tokens` counts only what the cache did not serve, and total_tokens
// witnesses it.
const HYPER_USAGE = {
  prompt_tokens: 479,
  completion_tokens: 373,
  total_tokens: 14164,
  prompt_tokens_details: { cached_tokens: 13312 },
};

const HYPER_USAGE_WITHOUT_TOTAL = { ...HYPER_USAGE, total_tokens: undefined };

test('folds exclusive cached tokens on the totals alone, with no flag set', async () => {
  const frames = await runWithFrames(invocation(), eventFrame(usageChunk(HYPER_USAGE)));
  const frame = frames[0];
  if (frame.type !== 'event') throw new Error('expected event frame');
  const usage = usageRecord(frame.event.usage!);
  assertEquals(usage.prompt_tokens, 13791);
  assertEquals(usage.total_tokens, 14164);
  assertEquals(usage.prompt_tokens_details, { cached_tokens: 13312 });
});

test('folds flat cached_tokens into prompt_tokens when total_tokens witnesses the exclusive convention', async () => {
  const frames = await runWithFrames(
    invocation(),
    eventFrame(usageChunk({
      prompt_tokens: 479,
      completion_tokens: 373,
      total_tokens: 14164,
      cached_tokens: 13312,
    })),
  );
  const frame = frames[0];
  if (frame.type !== 'event') throw new Error('expected event frame');
  const usage = usageRecord(frame.event.usage!);
  assertEquals(usage.prompt_tokens, 13791);
  assertEquals(usage.prompt_tokens_details, { cached_tokens: 13312 });
  assertEquals('cached_tokens' in usage, false);
});

test('does not apply exclusive-cache fold when targetApi is not openaiChatCompletions', async () => {
  const frames = await runWithFrames(
    invocation({ enabledFlags: new Set(['usage-exclusive-cached-tokens']), targetApi: 'openaiResponses' }),
    eventFrame(usageChunk(HYPER_USAGE_WITHOUT_TOTAL)),
  );
  const frame = frames[0];
  if (frame.type !== 'event') throw new Error('expected event frame');
  const usage = usageRecord(frame.event.usage!);
  assertEquals(usage.prompt_tokens, 479);
});
