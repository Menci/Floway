import { test } from 'vitest';

import { suppressThoughtParts } from '../../../../../src/data-plane/chat/gemini-generate-content/interceptors/suppress-thought-parts.ts';
import { mockChatGatewayCtx } from '../../../../test-utils/gateway-ctx.ts';
import { eventFrame, type ProtocolFrame } from '@floway-dev/protocols/common';
import type { GeminiGenerateContentPayload, GeminiGenerateContentStreamEvent } from '@floway-dev/protocols/gemini-generate-content';
import { assertEquals, stubModelCandidate, testTelemetryModelIdentity } from '@floway-dev/test-utils';
import { type ExecuteResult, eventResult, type GeminiGenerateContentInvocation } from '@floway-dev/upstream';

const stubCtx = mockChatGatewayCtx();

const invocation = (payload: GeminiGenerateContentPayload): GeminiGenerateContentInvocation => ({
  payload,
  candidate: stubModelCandidate(),
  targetApi: 'anthropicMessages',
  headers: new Headers(),
});

const streamingResult = (events: GeminiGenerateContentStreamEvent[]) => (): Promise<ExecuteResult<ProtocolFrame<GeminiGenerateContentStreamEvent>>> =>
  Promise.resolve(eventResult(
    (async function* (): AsyncGenerator<ProtocolFrame<GeminiGenerateContentStreamEvent>> {
      for (const event of events) yield eventFrame(event);
    })(),
    testTelemetryModelIdentity,
  ));

const collect = async (events: AsyncIterable<ProtocolFrame<GeminiGenerateContentStreamEvent>>): Promise<GeminiGenerateContentStreamEvent[]> => {
  const out: GeminiGenerateContentStreamEvent[] = [];
  for await (const frame of events) if (frame.type === 'event') out.push(frame.event);
  return out;
};

test('drops thought parts and suppresses candidates that become empty without a finishReason', async () => {
  const upstream: GeminiGenerateContentStreamEvent[] = [
    {
      candidates: [
        {
          index: 0,
          content: {
            role: 'model',
            parts: [
              { thought: true, text: 'reasoning...' },
              { text: 'final answer' },
            ],
          },
        },
      ],
    },
    {
      candidates: [
        {
          index: 0,
          content: { role: 'model', parts: [{ thought: true, text: 'more reasoning' }] },
        },
      ],
    },
  ];

  const res = await suppressThoughtParts(invocation({ contents: [] }), stubCtx, streamingResult(upstream));
  if (res.type !== 'events') throw new Error('expected events');

  assertEquals(await collect(res.events), [
    {
      candidates: [
        {
          index: 0,
          content: { role: 'model', parts: [{ text: 'final answer' }] },
        },
      ],
    },
  ]);
});

test('preserves an empty candidate when it carries a finishReason', async () => {
  const upstream: GeminiGenerateContentStreamEvent[] = [
    {
      candidates: [
        {
          index: 0,
          content: { role: 'model', parts: [{ thought: true, text: 'reasoning...' }] },
          finishReason: 'STOP',
        },
      ],
    },
  ];

  const res = await suppressThoughtParts(invocation({ contents: [] }), stubCtx, streamingResult(upstream));
  if (res.type !== 'events') throw new Error('expected events');

  assertEquals(await collect(res.events), [
    {
      candidates: [
        {
          index: 0,
          content: { role: 'model', parts: [] },
          finishReason: 'STOP',
        },
      ],
    },
  ]);
});

test('passes thought parts through when includeThoughts is opted in', async () => {
  const upstream: GeminiGenerateContentStreamEvent[] = [
    {
      candidates: [
        {
          index: 0,
          content: {
            role: 'model',
            parts: [
              { thought: true, text: 'reasoning...' },
              { text: 'final answer' },
            ],
          },
        },
      ],
    },
  ];

  const res = await suppressThoughtParts(
    invocation({ contents: [], generationConfig: { thinkingConfig: { includeThoughts: true } } }),
    stubCtx,
    streamingResult(upstream),
  );
  if (res.type !== 'events') throw new Error('expected events');

  assertEquals(await collect(res.events), upstream);
});

test('passes thought parts through on native geminiGenerateContent target even without includeThoughts', async () => {
  const upstream: GeminiGenerateContentStreamEvent[] = [
    {
      candidates: [{
        index: 0,
        content: {
          role: 'model',
          parts: [
            { thought: true, text: 'reasoning...', thoughtSignature: 'sig_1' },
            { text: 'final answer' },
          ],
        },
        finishReason: 'STOP',
      }],
    },
  ];
  const res = await suppressThoughtParts(
    { ...invocation({ contents: [] }), targetApi: 'geminiGenerateContent' },
    stubCtx,
    streamingResult(upstream),
  );
  if (res.type !== 'events') throw new Error('expected events');

  assertEquals(await collect(res.events), upstream);
});

test('strips thought parts from candidate chunks that carry a null error field', async () => {
  const upstream = [
    {
      error: null,
      candidates: [{
        index: 0,
        content: {
          role: 'model',
          parts: [
            { thought: true, text: 'reasoning...' },
            { text: 'visible' },
          ],
        },
      }],
    },
    {
      error: null,
      candidates: [{
        index: 0,
        content: { role: 'model', parts: [{ thought: true, text: 'only thought' }] },
      }],
    },
  ] as unknown as GeminiGenerateContentStreamEvent[];

  const res = await suppressThoughtParts(invocation({ contents: [] }), stubCtx, streamingResult(upstream));
  if (res.type !== 'events') throw new Error('expected events');

  assertEquals(await collect(res.events), [
    {
      error: null,
      candidates: [{
        index: 0,
        content: { role: 'model', parts: [{ text: 'visible' }] },
      }],
    },
  ] as unknown as GeminiGenerateContentStreamEvent[]);
});
