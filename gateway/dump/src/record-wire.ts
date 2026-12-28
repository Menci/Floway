import type { OpenedCaptureFrame } from './capture-frame.ts';
import { contentTypeOf, openBodyChunks, renderOpenBody } from './wire.ts';
import type { DumpMetadata } from '@floway-dev/gateway-contracts';

export type BodySource = () => Promise<ReadableStream<Uint8Array>>;

export interface RecordWireInput {
  readonly meta: DumpMetadata;
  readonly requestHeaders: Array<[string, string]>;
  // Null when the request had no body.
  readonly requestBody: BodySource | null;
  // Null when no response was captured.
  readonly responseHeaders: Array<[string, string]> | null;
  readonly responseBody: { readonly type: 'events' | 'bytes'; readonly open: BodySource } | null;
  // The pre-translation upstream view lives either in the capture frame or in
  // a file of its own.
  readonly captureFrame: OpenedCaptureFrame | null;
  readonly upstreamBody: { readonly type: 'events' | 'bytes'; readonly open: BodySource } | null;
}

const textEncoder = new TextEncoder();
const text = (value: string): Uint8Array => textEncoder.encode(value);
const J = JSON.stringify;

const emptyBody: BodySource = async () => new ReadableStream<Uint8Array>({ start: controller => controller.close() });

async function* renderStoredBody(
  body: { readonly type: 'events' | 'bytes'; readonly open: BodySource } | null,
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
  yield* renderOpenBody(body?.open ?? emptyBody, contentType, signal);
  yield text('}');
}

// Streams the JSON text of a `DumpRecord`. Every body is copied from its file
// through a bounded slice, so a record costs the same memory at any size.
export async function* renderDumpRecordWire(input: RecordWireInput, signal?: AbortSignal): AsyncGenerator<Uint8Array> {
  const { meta, captureFrame } = input;
  try {
    yield text('{');
    if (captureFrame !== null) {
      yield text('"capture":');
      yield* captureFrame.renderCapture();
      yield text(',');
    }
    yield text(`"meta":${J(meta)},"request":{"method":${J(meta.method)},"path":${J(meta.path)},"headers":${J(input.requestHeaders)},"body":`);
    yield* renderOpenBody(input.requestBody ?? emptyBody, contentTypeOf(input.requestHeaders), signal);
    const responseHeaders = input.responseHeaders ?? [];
    yield text(`},"response":{"status":${J(meta.status)},"headers":${J(responseHeaders)},"body":`);
    if (input.responseHeaders === null) yield text('{"type":"none"}');
    else yield* renderStoredBody(input.responseBody, contentTypeOf(responseHeaders), signal);
    if (captureFrame?.hasUpstream === true) {
      yield text(',"upstream":');
      yield* captureFrame.renderUpstream();
    } else if (input.upstreamBody !== null) {
      // Status and headers were not persisted for this view; the bytes case
      // carries an api-error envelope that the dashboard renders as a body.
      yield text(',"upstream":{"status":null,"headers":[],"body":');
      yield* renderStoredBody(input.upstreamBody, '', signal);
      yield text('}');
    }
    yield text('}}');
  } finally {
    await captureFrame?.cancel();
  }
}
