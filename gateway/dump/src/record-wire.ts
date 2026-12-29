import type { StoredDumpCapture } from './storage-codec.ts';
import {
  contentTypeOf,
  openBodyChunks,
  redactSensitiveHeaders,
  renderBody,
  renderOpenBody,
} from './wire.ts';
import type { DumpBody, DumpMetadata } from '@floway-dev/gateway-contracts';

export type BodySource = () => Promise<ReadableStream<Uint8Array>>;

export interface StoredBodySource {
  readonly open: BodySource;
  readonly encoding?: DumpBody['encoding'];
}

export interface RecordWireInput {
  readonly meta: DumpMetadata;
  readonly requestHeaders: Array<[string, string]>;
  // Null when the request had no body.
  readonly requestBody: StoredBodySource | null;
  // Null when no response was captured.
  readonly responseHeaders: Array<[string, string]> | null;
  readonly responseBody: ({ readonly type: 'events' | 'bytes' } & StoredBodySource) | null;
  // Decoded capture JSON document when `response_upstream_body_descriptor`
  // holds a capture record; spilled blob references open lazily via `openBlob`.
  readonly storedCapture: StoredDumpCapture | null;
  readonly openBlob: (fileKey: string) => Promise<ReadableStream<Uint8Array>>;
  readonly upstreamBody: ({ readonly type: 'events' | 'bytes' } & StoredBodySource) | null;
}

type StoredCaptureBody = StoredDumpCapture['capture']['exchanges'][number]['request']['body'];

const textEncoder = new TextEncoder();
const text = (value: string): Uint8Array => textEncoder.encode(value);
const J = JSON.stringify;

const emptyBody: BodySource = async () => new ReadableStream<Uint8Array>({ start: controller => controller.close() });

async function* renderKnownOrDetectedBody(
  body: StoredBodySource | null,
  contentType: string,
  signal?: AbortSignal,
): AsyncGenerator<Uint8Array> {
  if (body?.encoding !== undefined) {
    yield* renderBody(body.encoding, openBodyChunks(body.open, signal));
    return;
  }
  yield* renderOpenBody(body?.open ?? emptyBody, contentType, signal);
}

async function* renderStoredBody(
  body: ({ readonly type: 'events' | 'bytes' } & StoredBodySource) | null,
  contentType: string,
  signal?: AbortSignal,
): AsyncGenerator<Uint8Array> {
  if (body?.type === 'events') {
    yield text('{"type":"stream","events":');
    yield* openBodyChunks(body.open, signal);
    yield text('}');
    return;
  }
  yield text('{"type":"bytes","body":');
  yield* renderKnownOrDetectedBody(body, contentType, signal);
  yield text('}');
}

async function* renderStoredCaptureBody(
  body: StoredCaptureBody,
  openBlob: (fileKey: string) => Promise<ReadableStream<Uint8Array>>,
  signal?: AbortSignal,
): AsyncGenerator<Uint8Array> {
  if ('data' in body) {
    yield text(J(body));
    return;
  }
  yield* renderBody(body.encoding, openBodyChunks(() => openBlob(body.fileKey), signal));
}

async function* renderCapture(
  capture: StoredDumpCapture['capture'],
  openBlob: (fileKey: string) => Promise<ReadableStream<Uint8Array>>,
  signal?: AbortSignal,
): AsyncGenerator<Uint8Array> {
  yield text('{"exchanges":[');
  for (const [index, exchange] of capture.exchanges.entries()) {
    const { request, response } = exchange;
    yield text(`${index === 0 ? '' : ','}{"upstreamId":${J(exchange.upstreamId)},"request":{"url":${J(request.url)},"method":${J(request.method)},"headers":${J(redactSensitiveHeaders(request.headers))},"body":`);
    yield* renderStoredCaptureBody(request.body, openBlob, signal);
    yield text('},"response":');
    if (response === null) {
      yield text('null');
    } else {
      yield text(`{"status":${J(response.status)},"headers":${J(redactSensitiveHeaders(response.headers))},"body":`);
      yield* renderStoredCaptureBody(response.body, openBlob, signal);
      yield text(`,"complete":${J(response.complete)},"error":${J(response.error)}}`);
    }
    yield text(`,"error":${J(exchange.error)}}`);
  }
  yield text(']');
  if (capture.response !== undefined) {
    yield text(',"response":{"body":');
    yield* renderStoredCaptureBody(capture.response.body, openBlob, signal);
    yield text(`,"complete":${J(capture.response.complete)},"error":${J(capture.response.error)}}`);
  }
  yield text('}');
}

async function* renderCapturedUpstream(
  upstream: NonNullable<StoredDumpCapture['upstream']>,
  openBlob: (fileKey: string) => Promise<ReadableStream<Uint8Array>>,
  signal?: AbortSignal,
): AsyncGenerator<Uint8Array> {
  yield text(`{"status":${J(upstream.status)},"headers":${J(redactSensitiveHeaders(upstream.headers))},"body":`);
  if (upstream.body.type === 'stream') {
    yield text(`{"type":"stream","events":${J(upstream.body.events)}}`);
  } else if (upstream.body.type === 'bytes') {
    yield text('{"type":"bytes","body":');
    yield* renderStoredCaptureBody(upstream.body.body, openBlob, signal);
    yield text('}');
  } else {
    yield text('{"type":"none"}');
  }
  yield text('}');
}

// Streams the JSON text of a `DumpRecord`. Every spilled body streams from its
// own gzipped file in bounded slices, so a record costs the same memory at any
// size.
export async function* renderDumpRecordWire(input: RecordWireInput, signal?: AbortSignal): AsyncGenerator<Uint8Array> {
  const { meta, storedCapture, openBlob } = input;
  yield text('{');
  if (storedCapture !== null) {
    yield text('"capture":');
    yield* renderCapture(storedCapture.capture, openBlob, signal);
    yield text(',');
  }
  yield text(`"meta":${J(meta)},"request":{"method":${J(meta.method)},"path":${J(meta.path)},"headers":${J(input.requestHeaders)},"body":`);
  yield* renderKnownOrDetectedBody(input.requestBody, contentTypeOf(input.requestHeaders), signal);
  const responseHeaders = input.responseHeaders ?? [];
  yield text(`},"response":{"status":${J(meta.status)},"headers":${J(responseHeaders)},"body":`);
  if (input.responseHeaders === null) yield text('{"type":"none"}');
  else yield* renderStoredBody(input.responseBody, contentTypeOf(responseHeaders), signal);
  if (storedCapture?.upstream !== undefined) {
    yield text(',"upstream":');
    yield* renderCapturedUpstream(storedCapture.upstream, openBlob, signal);
  } else if (input.upstreamBody !== null) {
    // Status and headers were not persisted for this view; the bytes case
    // carries an api-error envelope that the dashboard renders as a body.
    yield text(',"upstream":{"status":null,"headers":[],"body":');
    yield* renderStoredBody(input.upstreamBody, '', signal);
    yield text('}');
  }
  yield text('}}');
}
