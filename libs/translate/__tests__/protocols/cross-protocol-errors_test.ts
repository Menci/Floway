import { expect, test } from 'vitest';

import { requireTrip } from './require-trip.ts';
import type { IRErrorPayload } from '../../src/ir/output/error.ts';
import { readAnthropicMessagesEvents } from '../../src/protocols/anthropic-messages/as-target/events.ts';
import { readOpenAIChatCompletionsEvents } from '../../src/protocols/openai-chat-completions/as-target/events.ts';
import { readOpenAIResponsesEvents } from '../../src/protocols/openai-responses/as-target/events.ts';
import { rawJSON } from '../../src/shared/json/raw-json.ts';
import { createTestSidecarCodec } from '../round-trip/sidecar-codec.ts';
import { createRoundTripReaderCapture } from '../round-trip/test-helpers.ts';
import { collect, iterate } from '../shared/iterables.ts';
import { PROMPT_TOO_LONG_MESSAGE } from '@floway-dev/protocols/anthropic-messages';
import { eventFrame, type ProtocolFrame } from '@floway-dev/protocols/common';
import {
  routeAnthropicMessagesViaGeminiGenerateContent,
  routeAnthropicMessagesViaOpenAIChatCompletions,
  routeAnthropicMessagesViaOpenAIResponses,
  routeGeminiGenerateContentViaAnthropicMessages,
  routeGeminiGenerateContentViaOpenAIResponses,
  routeOpenAIChatCompletionsViaOpenAIResponses,
  routeOpenAIResponsesViaAnthropicMessages,
  routeOpenAIResponsesViaOpenAIChatCompletions,
  type TranslateInputError,
  type TranslateTrip,
} from '@floway-dev/translate';

const options = () => ({ sidecarCodec: createTestSidecarCodec('error-routes') });
const chat = { stream: true, messages: [{ role: 'user' as const, content: 'hello' }] };
const responses = { stream: true, input: [{ type: 'message' as const, role: 'user' as const, content: 'hello' }] };
const messages = { stream: true, max_tokens: 16, messages: [{ role: 'user' as const, content: 'hello' }] };
const gemini = { contents: [{ role: 'user' as const, parts: [{ text: 'hello' }] }] };

const failure = {
  message: 'bad field', type: 'invalid_request_error', code: 'invalid_prompt', param: 'temperature',
  status: 'UPSTREAM_STATUS', msg: 'secondary message', retry_after: 7,
  provider_specific_fields: { request_id: 'req_1', retry_after: 9 },
};
const chatEvent = (error: IRErrorPayload) => ({
  id: 'error', object: 'chat.completion.chunk' as const, created: 0, model: 'm', choices: [], error,
});
const nestedEvent = (error: typeof failure) => ({ type: 'error' as const, error });

const expectedChat = {
  error: {
    message: failure.message, type: failure.type, code: failure.code, param: failure.param,
    provider_specific_fields: { status: failure.status, msg: failure.msg, request_id: 'req_1', retry_after: 9, retry_after_1: 7 },
  },
};
const expectedResponses = {
  type: 'error', message: failure.message, code: failure.code, param: failure.param,
  provider_specific_fields: { type: failure.type, status: failure.status, msg: failure.msg, request_id: 'req_1', retry_after: 9, retry_after_1: 7 },
};
const expectedMessages = {
  type: 'error', error: {
    type: failure.type, message: failure.message,
    provider_specific_fields: { code: failure.code, param: failure.param, status: failure.status, msg: failure.msg, request_id: 'req_1', retry_after: 9, retry_after_1: 7 },
  },
};
const expectedGemini = {
  error: {
    code: 400, status: 'INVALID_ARGUMENT', message: failure.message,
    details: [{
      '@type': 'type.googleapis.com/google.protobuf.Struct', value: {
        type: failure.type, code: failure.code, param: failure.param, status: failure.status,
        msg: failure.msg, request_id: 'req_1', retry_after: 9, retry_after_1: 7,
      },
    }],
  },
};

const verifyPhases = async <Payload, Source, Target>(
  pending: Promise<TranslateTrip<Payload, Source, Target> | TranslateInputError>,
  event: Target,
  expected: unknown,
) => {
  const trip = await requireTrip(pending);
  const http = trip.error(400, { error: failure });
  expect(http).toEqual({ status: 400, body: expected });
  const frames = await collect(trip.events(iterate([eventFrame(event)])));
  expect(frames).toHaveLength(1);
  const [frame] = frames;
  if (frame.type !== 'event') throw new Error('Expected the translated error event');
  const source = frame.event as Record<string, unknown>;
  const { sequence_number: _sequenceNumber, ...body } = source;
  expect(body).toEqual(expected);
};

const cases = [
  ['Chat via Responses', () => verifyPhases(routeOpenAIChatCompletionsViaOpenAIResponses(chat, options()), nestedEvent(failure), expectedChat)],
  ['Responses via Chat', () => verifyPhases(routeOpenAIResponsesViaOpenAIChatCompletions(responses, options()), chatEvent(failure), expectedResponses)],
  ['Responses via Messages', () => verifyPhases(routeOpenAIResponsesViaAnthropicMessages(responses, { ...options(), fallbackMaxOutputTokens: 16 }), nestedEvent(failure), expectedResponses)],
  ['Messages via Chat', () => verifyPhases(routeAnthropicMessagesViaOpenAIChatCompletions(messages, options()), chatEvent(failure), expectedMessages)],
  ['Gemini via Responses', () => verifyPhases(routeGeminiGenerateContentViaOpenAIResponses(gemini, options()), nestedEvent(failure), expectedGemini)],
  ['Gemini via Messages', () => verifyPhases(routeGeminiGenerateContentViaAnthropicMessages(gemini, { ...options(), fallbackMaxOutputTokens: 16 }), nestedEvent(failure), expectedGemini)],
] as const;

test.each(cases)('%s preserves the error fields in both phases', async (_name, run) => { await run(); });

test.each([
  { message: 'failed' },
  { message: 'failed', type: 'classification', code: null, param: null },
])('OpenAI errors preserve absent and nullable fields independently: %j', async error => {
  const chatTrip = await requireTrip(routeOpenAIChatCompletionsViaOpenAIResponses(chat, options()));
  const responsesTrip = await requireTrip(routeOpenAIResponsesViaOpenAIChatCompletions(responses, options()));
  expect(chatTrip.error(502, { error })?.body).toEqual({ error });
  const expected = {
    type: 'error', message: error.message,
    ...('code' in error ? { code: error.code } : {}),
    ...('param' in error ? { param: error.param } : {}),
    ...('type' in error ? { provider_specific_fields: { type: error.type } } : {}),
  };
  expect(responsesTrip.error(502, { error })?.body).toEqual(expected);
  expect(await collect(chatTrip.events(iterate([eventFrame({ type: 'error', error } as const)])))).toEqual([eventFrame({ error })]);
  expect(await collect(responsesTrip.events(iterate([eventFrame(chatEvent(error))])))).toEqual([eventFrame({ ...expected, sequence_number: 0 })]);
});

test('Anthropic error envelopes drop the transport discriminant and keep outer request_id in both phases', async () => {
  const trip = await requireTrip(routeOpenAIResponsesViaAnthropicMessages(responses, { ...options(), fallbackMaxOutputTokens: 16 }));
  const envelope = {
    type: 'error' as const,
    error: { type: 'overloaded_error', message: 'Overloaded' },
    request_id: 'req_anth_1',
  };
  const expected = {
    type: 'error',
    message: 'Overloaded',
    provider_specific_fields: { type: 'overloaded_error', request_id: 'req_anth_1' },
  };
  expect(trip.error(529, envelope)?.body).toEqual(expected);
  const frames = await collect(trip.events(iterate([eventFrame(envelope)])));
  expect(frames).toEqual([eventFrame({ ...expected, sequence_number: 0 })]);
});

test('Responses flat errors remove transport discriminants before restatement', async () => {
  const trip = await requireTrip(routeOpenAIChatCompletionsViaOpenAIResponses(chat, options()));
  const error = { type: 'error' as const, sequence_number: 17, message: 'failed', code: null, param: null };
  const frames = await collect(trip.events(iterate([eventFrame(error)])));
  expect(trip.error(502, error)?.body).toEqual({
    error: { message: 'failed', code: null, param: null },
  });
  expect(frames).toEqual([eventFrame({ error: { message: 'failed', code: null, param: null } })]);
});

test('native target errors retain canonical object identity', async () => {
  const chatRecords = await collect(readOpenAIChatCompletionsEvents(iterate([eventFrame(chatEvent(failure))]), {
    roundTrip: createRoundTripReaderCapture<'openaiChatCompletions'>().roundTrip,
  }));
  const messagesRecords = await collect(readAnthropicMessagesEvents(iterate([eventFrame(nestedEvent(failure))]), {
    roundTrip: createRoundTripReaderCapture<'anthropicMessages'>().roundTrip,
  }));
  const responsesRecords = await collect(readOpenAIResponsesEvents(iterate([eventFrame(nestedEvent(failure))]), {
    roundTrip: createRoundTripReaderCapture<'openaiResponses'>().roundTrip,
  }));
  for (const records of [chatRecords, messagesRecords, responsesRecords]) {
    const record = records.find(value => value.type === 'error');
    expect(record?.error).toBe(failure);
  }
});

test('maps Google RPC status errors across HTTP and stream phases onto client protocol error shapes', async () => {
  const googleError = {
    error: {
      code: 429,
      message: 'Quota exceeded.',
      status: 'RESOURCE_EXHAUSTED',
      details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '5s' }],
    },
  };
  const messagesTrip = await requireTrip(routeAnthropicMessagesViaGeminiGenerateContent(messages, options()));
  const messagesHttp = messagesTrip.error(429, googleError);
  expect(messagesHttp?.status).toBe(429);
  expect(messagesHttp?.body).toEqual({
    type: 'error',
    error: {
      type: 'rate_limit_error',
      message: 'Quota exceeded.',
      provider_specific_fields: {
        code: 429,
        status: 'RESOURCE_EXHAUSTED',
        details: googleError.error.details,
      },
    },
  });
  const messagesStream = await collect(messagesTrip.events(iterate([eventFrame(googleError)])));
  expect(messagesStream).toEqual([eventFrame(messagesHttp?.body)]);
});

test.each([
  ['Messages', () => routeAnthropicMessagesViaOpenAIResponses(messages, options())],
  ['Gemini', () => routeGeminiGenerateContentViaOpenAIResponses(gemini, options())],
] as const)('%s context overflow keeps the same recognized semantics in both phases', async (protocol, create) => {
  const trip = await create();
  if (trip.type === 'input-error') throw new Error(trip.message);
  const error = { message: 'too long', code: 'context_length_exceeded' };
  const http = trip.error(502, { error });
  expect(http?.status).toBe(400);
  const frames: ProtocolFrame<unknown>[] = [];
  for await (const frame of trip.events(iterate([eventFrame({ type: 'error', error } as const)]))) frames.push(frame);
  expect(frames).toEqual([eventFrame(http?.body)]);
  expect(http?.body).toMatchObject(protocol === 'Messages'
    ? { error: { type: 'invalid_request_error', message: PROMPT_TOO_LONG_MESSAGE } }
    : { error: { code: 400, status: 'INVALID_ARGUMENT', message: 'too long' } });
});

test('preserves JSON.rawJSON values inside translated error payloads', async () => {
  const trip = await requireTrip(routeOpenAIChatCompletionsViaOpenAIResponses(chat, options()));
  const limit = rawJSON.rawJSON('9007199254740993');
  const fraction = rawJSON.rawJSON('1.0');
  const translated = trip.error(502, { error: { message: 'failed', limit, fraction } });
  expect(translated?.status).toBe(502);
  expect(translated?.body).toEqual({
    error: { message: 'failed', provider_specific_fields: { limit, fraction } },
  });
  const details = (translated?.body as { error: { provider_specific_fields: { limit: unknown; fraction: unknown } } }).error.provider_specific_fields;
  expect(details.limit).toBe(limit);
  expect(details.fraction).toBe(fraction);
  expect(JSON.stringify(translated?.body)).toBe('{"error":{"message":"failed","provider_specific_fields":{"limit":9007199254740993,"fraction":1.0}}}');
});
