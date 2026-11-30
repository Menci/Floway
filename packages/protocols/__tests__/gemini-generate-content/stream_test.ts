import { expect, test } from 'vitest';

import { eventFrame } from '../../src/common/index.ts';
import { decodeGeminiGenerateContentStream, parseGeminiGenerateContentStream } from '../../src/gemini-generate-content/stream.ts';
import { GEMINI_GENERATE_CONTENT_MISSING_TERMINAL_MESSAGE } from '../../src/gemini-generate-content/to-result.ts';
import { sseByteStream, sseFrame } from '../common/test-utils.ts';
import type { Result } from '@floway-dev/pipeline';
import { assertEquals } from '@floway-dev/test-utils';

const collect = async <T>(events: AsyncIterable<T>): Promise<T[]> => {
  const collected: T[] = [];
  for await (const event of events) collected.push(event);
  return collected;
};

test('parseGeminiGenerateContentStream yields a pretty-printed bare error body as one error event', async () => {
  const chunk = { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Hel' }] } }] };
  const error = { error: { code: 500, message: 'Internal error encountered.', status: 'INTERNAL' } };
  const body = new Response(`data: ${JSON.stringify(chunk)}\n\n${JSON.stringify(error, null, 2)}\n`).body!;

  assertEquals(await collect(parseGeminiGenerateContentStream(body)), [eventFrame(chunk), eventFrame(error)]);
});

test.each([
  { field: 'content', content: null, cause: null },
  { field: 'content.parts', content: { role: 'model', parts: 42 }, cause: 42 },
])('Gemini rejects malformed candidate $field before emitting a typed event', async ({ field, content, cause }) => {
  const event = { candidates: [{ index: 0, finishReason: 'STOP', content }] };
  const body = sseByteStream(sseFrame(JSON.stringify(event)));
  expect(await collect(decodeGeminiGenerateContentStream(body))).toMatchObject([
    {
      ok: false,
      error: { kind: 'protocol', event, cause: { cause, message: expect.stringContaining(`candidates[0].${field}`) } },
    },
  ]);
});

test('Gemini preserves a finish-only candidate with an open finish reason', async () => {
  const event = { candidates: [{ index: 0, finishReason: 'VENDOR_FINISH' }] };
  const body = sseByteStream(sseFrame(JSON.stringify(event)));
  expect(await collect(decodeGeminiGenerateContentStream(body))).toEqual([{ ok: true, value: event }]);
});

test('Gemini decodes a bare JSON error body as a terminal protocol error without yielding further items', async () => {
  const chunk = { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Hel' }] } }] };
  const error = { error: { code: 500, message: 'Internal error encountered.', status: 'INTERNAL' } };
  const raw = new TextEncoder().encode(`data: ${JSON.stringify(chunk)}\n\n${JSON.stringify(error, null, 2)}\n\ndata: {"candidates":[{"index":0,"finishReason":"STOP"}]}\n\n`);
  const body = async function* (): AsyncGenerator<Result<Uint8Array, never>> {
    yield { ok: true, value: raw };
  };

  expect(await collect(decodeGeminiGenerateContentStream(body()))).toMatchObject([
    { ok: true, value: chunk },
    { ok: false, error: { kind: 'protocol', event: error, cause: { message: expect.stringContaining('Internal error encountered.') } } },
  ]);
});

test('Gemini rejects premature [DONE] when candidates only carry non-terminal finishReason values', async () => {
  const partial = { candidates: [{ index: 0, content: { parts: [{ text: 'partial' }] }, finishReason: 'FINISH_REASON_UNSPECIFIED' }] };
  const body = sseByteStream(sseFrame(JSON.stringify(partial)), sseFrame('[DONE]'));
  expect(await collect(decodeGeminiGenerateContentStream(body))).toMatchObject([
    { ok: true, value: partial },
    { ok: false, error: { kind: 'protocol', cause: { message: GEMINI_GENERATE_CONTENT_MISSING_TERMINAL_MESSAGE } } },
  ]);
});

test('Gemini completes on promptFeedback blockReason and ignores non-blocking sentinels', async () => {
  const blocked = { promptFeedback: { blockReason: 'SAFETY' } };
  expect(await collect(decodeGeminiGenerateContentStream(sseByteStream(sseFrame(JSON.stringify(blocked)))))).toEqual([
    { ok: true, value: blocked },
  ]);

  const nonBlocking = { promptFeedback: { blockReason: 'BLOCK_REASON_UNSPECIFIED' } };
  expect(await collect(decodeGeminiGenerateContentStream(sseByteStream(sseFrame(JSON.stringify(nonBlocking)))))).toMatchObject([
    { ok: true, value: nonBlocking },
    { ok: false, error: { kind: 'protocol', cause: { message: GEMINI_GENERATE_CONTENT_MISSING_TERMINAL_MESSAGE } } },
  ]);
});
