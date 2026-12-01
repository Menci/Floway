import { expect, test } from 'vitest';

import { createGeminiGenerateContentEventAccumulator } from '../../src/gemini-generate-content/reassemble.ts';
import { decodeGeminiGenerateContentStream } from '../../src/gemini-generate-content/stream.ts';
import { GEMINI_GENERATE_CONTENT_MISSING_TERMINAL_MESSAGE } from '../../src/gemini-generate-content/to-result.ts';
import {
  collect,
  encodeSseFrames,
  errorAfterByteStream,
  hangingAfterByteStream,
  resultByteStream,
  sseByteStream,
  sseFrame,
  textByteStream,
} from '../common/test-utils.ts';

test('decodeGeminiGenerateContentStream yields a pretty-printed bare error body as terminal protocol Err preserving payload', async () => {
  const chunk = { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Hel' }] } }] };
  const error = { error: { code: 500, message: 'Internal error encountered.', status: 'INTERNAL' } };
  const items = await collect(decodeGeminiGenerateContentStream(
    textByteStream(`data: ${JSON.stringify(chunk)}\n\n${JSON.stringify(error, null, 2)}\n`),
  ));

  expect(items).toHaveLength(2);
  expect(items[0]).toEqual({ ok: true, value: chunk });
  const terminal = items[1]!;
  expect(terminal.ok).toBe(false);
  if (!terminal.ok) {
    expect(terminal.error.kind).toBe('protocol');
    expect(terminal.error.event).toEqual(error);
    expect((terminal.error.cause as Error).message).toContain('Internal error encountered.');
  }
});

test('decodeGeminiGenerateContentStream completes immediately on blocking promptFeedback without pulling transport EOF or post-completion errors', async () => {
  const blocked = { promptFeedback: { blockReason: 'SAFETY' } };
  const payload = encodeSseFrames(sseFrame(JSON.stringify(blocked)));

  const hanging = hangingAfterByteStream(payload);
  expect(await collect(decodeGeminiGenerateContentStream(hanging.stream))).toEqual([
    { ok: true, value: blocked },
  ]);
  expect(hanging.pulls()).toBe(1);
  expect(hanging.returned()).toBe(false);

  const rst = errorAfterByteStream(payload, { kind: 'transport' as const, cause: new Error('ECONNRESET') });
  expect(await collect(decodeGeminiGenerateContentStream(rst.stream))).toEqual([
    { ok: true, value: blocked },
  ]);
  expect(rst.pulls()).toBe(1);
  expect(rst.returned()).toBe(false);
});

test('decodeGeminiGenerateContentStream ignores [DONE], preserves trailing usage chunks, and checks candidate completion at EOF', async () => {
  const partChunk = { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'hello' }] }, finishReason: 'STOP' }] };
  const usageChunk = { usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 3, totalTokenCount: 5 } };

  const completed = await collect(decodeGeminiGenerateContentStream(sseByteStream(
    sseFrame('[DONE]'),
    sseFrame(JSON.stringify(partChunk)),
    sseFrame('[DONE]'),
    sseFrame(JSON.stringify(usageChunk)),
  )));
  expect(completed).toEqual([
    { ok: true, value: partChunk },
    { ok: true, value: usageChunk },
  ]);

  const truncatedChunk = { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'half' }] } }] };
  const incomplete = await collect(decodeGeminiGenerateContentStream(sseByteStream(
    sseFrame(JSON.stringify(truncatedChunk)),
    sseFrame('[DONE]'),
  )));
  expect(incomplete).toHaveLength(2);
  expect(incomplete[0]).toEqual({ ok: true, value: truncatedChunk });
  const err = incomplete[1]!;
  expect(err.ok).toBe(false);
  if (!err.ok) {
    expect(err.error.kind).toBe('protocol');
    expect((err.error.cause as Error).message).toBe(GEMINI_GENERATE_CONTENT_MISSING_TERMINAL_MESSAGE);
  }
});

test('decodeGeminiGenerateContentStream tolerates null optional candidates, content, and parts while rejecting non-null invalid shapes', async () => {
  const nullCandidates = { candidates: null, usageMetadata: { promptTokenCount: 1, totalTokenCount: 1 } };
  const nullParts = { candidates: [{ index: 0, content: { role: 'model', parts: null } }] };
  const textChunk = { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'ok' }] } }] };
  const nullContentFinish = { candidates: [{ index: 0, content: null, finishReason: 'STOP' }] };

  const valid = await collect(decodeGeminiGenerateContentStream(sseByteStream(
    sseFrame(JSON.stringify(nullCandidates)),
    sseFrame(JSON.stringify(nullParts)),
    sseFrame(JSON.stringify(textChunk)),
    sseFrame(JSON.stringify(nullContentFinish)),
  )));
  expect(valid).toEqual([
    { ok: true, value: nullCandidates },
    { ok: true, value: nullParts },
    { ok: true, value: textChunk },
    { ok: true, value: nullContentFinish },
  ]);

  const accumulator = createGeminiGenerateContentEventAccumulator();
  for (const item of valid) {
    if (item.ok) accumulator.accept(item.value);
  }
  expect(accumulator.result().candidates).toEqual([
    {
      index: 0,
      content: { role: 'model', parts: [{ text: 'ok' }] },
      finishReason: 'STOP',
    },
  ]);

  const invalidCandidates = await collect(decodeGeminiGenerateContentStream(sseByteStream(
    sseFrame(JSON.stringify({ candidates: 'invalid' })),
  )));
  expect(invalidCandidates).toHaveLength(1);
  expect(invalidCandidates[0]?.ok).toBe(false);

  const invalidContent = await collect(decodeGeminiGenerateContentStream(sseByteStream(
    sseFrame(JSON.stringify({ candidates: [{ index: 0, content: 'invalid' }] })),
  )));
  expect(invalidContent).toHaveLength(1);
  expect(invalidContent[0]?.ok).toBe(false);

  const invalidParts = await collect(decodeGeminiGenerateContentStream(sseByteStream(
    sseFrame(JSON.stringify({ candidates: [{ index: 0, content: { role: 'model', parts: 42 } }] })),
  )));
  expect(invalidParts).toHaveLength(1);
  expect(invalidParts[0]?.ok).toBe(false);

  const transportError = { kind: 'transport' as const, cause: new Error('socket closed') };
  const items = await collect(decodeGeminiGenerateContentStream(resultByteStream([
    { ok: false, error: transportError },
  ])));
  expect(items).toEqual([{ ok: false, error: transportError }]);
});
