// Asks one upstream for one model, to see whether it answers: a small request on
// the way that those of clients take. It is no client's, so it is neither logged
// nor counted in the usage.

import { isOpenAIChatCompletionsFirstOutputToken } from './pipelines/chat/common/index.ts';
import {
  bufferedBodyText,
  createGatewayServices,
} from './pipelines/common/index.ts';
import { getCompiledDataPlane, type CompiledDataPlane } from './pipelines/compiled.ts';
import type { GatewayModelCandidate, ModelTrial, ModelTrialKind } from '@floway-dev/gateway-catalog';
import { resolveClientSettings } from '@floway-dev/gateway-contracts';
import { generateServerSecret } from '@floway-dev/gateway-repo';
import {
  backgroundSchedulerFromContext,
  gatewayRuntimeBindingsFromContext,
  getRuntimeLocation,
  userFromContext,
  type AuthedContext,
} from '@floway-dev/gateway-runtime';
import { isJsonObject, parseJSONWithRawNumbers } from '@floway-dev/json-shared';
import { createHostScope, type StreamReader } from '@floway-dev/pipeline';
import type { BufferedHttpBody, HttpRequestBody, SseWritableFrame } from '@floway-dev/protocols/common';
import {
  isOpenAIChatCompletionsErrorEvent,
  type OpenAIChatCompletionsStreamEventEx,
} from '@floway-dev/protocols/openai-chat-completions';
import type { AbortedFailure } from '@floway-dev/upstream';

const TIME_LIMIT_SECONDS = 60;
const IMAGE_TIME_LIMIT_SECONDS = 180;

// Some upstreams answer an error with a whole page.
const MAX_ERROR_LENGTH = 2000;

const ROUTES = {
  chat: 'openaiChatCompletions',
  completion: 'openaiCompletions',
  image: 'openaiImagesGenerations',
  embedding: 'openaiEmbeddings',
  rerank: 'cohereV2Rerank',
  transcription: 'openaiAudioTranscriptions',
  decision: 'openAiDecisions',
} as const satisfies Record<ModelTrialKind, keyof CompiledDataPlane['httpRoutes']>;

// Half a second of silence: 16-bit mono PCM at 16 kHz.
const silentWav = (): Uint8Array => {
  const rate = 16_000;
  const byteLength = rate;
  const bytes = new Uint8Array(44 + byteLength);
  const view = new DataView(bytes.buffer);
  const text = (offset: number, value: string) => bytes.set(new TextEncoder().encode(value), offset);
  text(0, 'RIFF');
  view.setUint32(4, 36 + byteLength, true);
  text(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, byteLength, true);
  return bytes;
};

const JSON_BODIES: Record<Exclude<ModelTrialKind, 'transcription'>, object> = {
  // No limit on the output: providers disagree on its name and its least value.
  // The first output ends the trial.
  chat: { messages: [{ role: 'user', content: 'Reply with OK.' }], stream: true },
  completion: { prompt: '1 2 3', max_tokens: 1 },
  image: { prompt: 'A black dot on a white background', n: 1 },
  embedding: { input: 'OK' },
  rerank: { query: 'fruit', documents: ['apple', 'car'] },
  decision: {
    input: [{ role: 'user', content: 'Hello.' }],
    questions: [{ name: 'greeting', type: 'predicate', instructions: 'The message is a greeting.' }],
  },
};

const requestBody = (kind: ModelTrialKind, model: string): HttpRequestBody => {
  if (kind === 'transcription') {
    return {
      kind: 'multipart',
      parts: [
        { name: 'model', value: model },
        { name: 'file', value: { name: 'silence.wav', mediaType: 'audio/wav', bytes: silentWav() }, contentType: 'audio/wav' },
      ],
    };
  }
  // Numbers reach the pipelines in the form that the HTTP host parses them to.
  return { kind: 'json', value: parseJSONWithRawNumbers(JSON.stringify({ model, ...JSON_BODIES[kind] })) };
};

// Where the answers that the pipelines pass on unread hold their output. The
// text of silence is empty.
const OUTPUT_FIELDS: Partial<Record<ModelTrialKind, string>> = {
  completion: 'choices',
  image: 'data',
  embedding: 'data',
  transcription: 'text',
};

// Some upstreams answer an error with a status of success.
const hasOutput = (kind: ModelTrialKind, body: BufferedHttpBody): boolean => {
  const field = OUTPUT_FIELDS[kind];
  if (field === undefined) return true;
  const output = body.kind === 'json' && isJsonObject(body.value) ? body.value[field] : undefined;
  return Array.isArray(output) ? output.length > 0 : typeof output === 'string';
};

// What an error says, in any of the shapes the routes give it.
const errorText = (body: string): string => {
  let stated: unknown;
  try {
    const parsed = JSON.parse(body) as { error?: { message?: unknown } | string; message?: unknown } | null;
    const error = parsed?.error;
    stated = (typeof error === 'object' ? error?.message : undefined) ?? error ?? parsed?.message;
  } catch {
    // Not JSON: the text itself is the error.
  }
  return (typeof stated === 'string' ? stated : body).trim().slice(0, MAX_ERROR_LENGTH);
};

const ownText = (error: unknown): string => {
  if (!(error instanceof Error)) return String(error);
  if (error.message !== '') return error.message;
  // Node.js gives a host that refused on each of its addresses only a code.
  return 'code' in error ? String(error.code) : error.name;
};

// An error and its causes, those that repeat it left out.
const causeText = (error: unknown): string => {
  const texts: string[] = [];
  for (let current = error; current !== undefined && current !== null;) {
    const text = ownText(current);
    if (text !== texts.at(-1)) texts.push(text);
    current = current instanceof Error ? current.cause : null;
  }
  return texts.join(': ').slice(0, MAX_ERROR_LENGTH);
};

// Reads a chat up to its first output. Null once there is one.
const chatError = async (events: StreamReader<SseWritableFrame, AbortedFailure>): Promise<string | null> => {
  for await (const item of events) {
    if (!item.ok) return 'The response was broken off.';
    const frame = item.value;
    if (frame.type === 'sse-comment' || frame.data === '[DONE]') continue;
    const event = JSON.parse(frame.data) as OpenAIChatCompletionsStreamEventEx;
    if (isOpenAIChatCompletionsErrorEvent(event)) return errorText(frame.data);
    if (isOpenAIChatCompletionsFirstOutputToken(event)) return null;
  }
  return 'The response ended without any output.';
};

// Asks the upstream of `candidate` for its model on behalf of the caller,
// whether or not it is enabled and the caller may use it.
export const tryModel = async (
  c: AuthedContext,
  kind: ModelTrialKind,
  candidate: GatewayModelCandidate,
): Promise<ModelTrial> => {
  const user = userFromContext(c);
  const startedAt = Date.now();
  const services = createGatewayServices({
    auth: {
      user,
      apiKey: {
        id: 'trial',
        userId: user.id,
        name: 'trial',
        key: '',
        serverSecret: generateServerSecret(),
        createdAt: new Date(startedAt).toISOString(),
        upstreamIds: null,
        enabled: true,
        deletedAt: null,
        dumpRetentionSeconds: null,
      },
      upstreamIds: null,
      // An early stream would hide the status of a slow failure.
      clientSettings: resolveClientSettings({ key: { earlyStreamResponse: { mode: 'all', value: false } } }),
    },
    startedAt,
    runtimeLocation: getRuntimeLocation(c.req.raw),
    bindings: gatewayRuntimeBindingsFromContext(c),
    dump: null,
    trial: candidate,
  });

  const limitSeconds = kind === 'image' ? IMAGE_TIME_LIMIT_SECONDS : TIME_LIMIT_SECONDS;
  const limit = new AbortController();
  const timer = setTimeout(() => limit.abort(), limitSeconds * 1000);
  const host = createHostScope({
    signal: AbortSignal.any([c.req.raw.signal, limit.signal]),
    waitUntil: backgroundSchedulerFromContext(c),
  });
  const begun = performance.now();
  const finish = (status: number | null, error: string | null): ModelTrial => ({
    ok: error === null,
    ...(error !== null && limit.signal.aborted
      ? { status: null, error: `No answer within ${limitSeconds} seconds.` }
      : { status, error }),
    durationMs: Math.round(performance.now() - begun),
  });

  const call = host.run(getCompiledDataPlane().httpRoutes[ROUTES[kind]].entry, {
    'inbound.http.url': c.req.url,
    'inbound.http.method': 'POST',
    'inbound.http.headers': [['content-type', kind === 'transcription' ? 'multipart/form-data' : 'application/json']],
    'inbound.http.body': requestBody(kind, candidate.model.id),
  }, services);

  let status: number | null = null;
  let events: StreamReader<SseWritableFrame, AbortedFailure> | null = null;
  try {
    const { head, body } = (await call)['inbound.http.response'];
    status = head.status;
    if (body.kind === 'sse') {
      events = host.open(body.stream);
      return finish(status, await chatError(events));
    }
    const text = () => errorText(bufferedBodyText(body));
    if (status < 200 || status >= 300) return finish(status, text() || `The upstream returned HTTP ${status}.`);
    return finish(status, hasOutput(kind, body) ? null : `The response has no output: ${text()}`);
  } catch (error) {
    return finish(status, causeText(error));
  } finally {
    clearTimeout(timer);
    // The call first, so that the upstream request is aborted rather than read
    // to its end.
    host.cancel(call);
    events?.discard();
    host.close();
  }
};
