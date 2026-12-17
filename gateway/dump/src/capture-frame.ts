import type { z } from 'zod';

import { validateDumpStreamEvents } from './storage-codec.ts';
import { bytesToStream, FramedByteReader, iterableToStream, readChunks } from './stream.ts';
import {
  chooseBodyEncoding,
  contentTypeOf,
  redactSensitiveHeaders,
  renderBody,
} from './wire.ts';
import {
  dumpCaptureFrameSchema,
  type DumpWriteBody,
  type DumpWriteCapture,
  type StoredDumpUpstreamResponse,
} from '@floway-dev/gateway-contracts';
import { encodeJsonBody } from '@floway-dev/json-shared';

// A capture is stored as one stream: a JSON header line describing the
// capture, then the raw bytes of every body the header mentions, back to back,
// in the order `renderCapture` and `renderUpstream` consume them. Neither side
// holds more than a slice of a body.

type CaptureFrame = z.infer<typeof dumpCaptureFrameSchema>;

const textEncoder = new TextEncoder();
const text = (value: string): Uint8Array => textEncoder.encode(value);
const J = JSON.stringify;

interface FrameSection {
  readonly open: () => ReadableStream<Uint8Array>;
  readonly byteLength: number;
}

async function* frameChunks(header: CaptureFrame, sections: readonly FrameSection[]): AsyncGenerator<Uint8Array> {
  yield text(`${J(header)}\n`);
  for (const section of sections) {
    let written = 0;
    for await (const chunk of readChunks(section.open())) {
      written += chunk.byteLength;
      yield chunk;
    }
    if (written !== section.byteLength) {
      throw new Error(`dump capture body is ${written} bytes but its header declares ${section.byteLength}`);
    }
  }
}

export const encodeCaptureFrame = async (
  capture: DumpWriteCapture,
  responseContentType: string,
  upstream: StoredDumpUpstreamResponse | undefined,
  context: string,
): Promise<ReadableStream<Uint8Array>> => {
  const sections: FrameSection[] = [];
  const slot = async (body: DumpWriteBody, contentType: string) => {
    sections.push(body);
    return { encoding: await chooseBodyEncoding(body.open, contentType), byteLength: body.byteLength };
  };

  // Sections are appended in the order `renderCapture` and `renderUpstream` read them.
  const exchanges = [];
  for (const exchange of capture.exchanges) {
    const request = { ...exchange.request, body: await slot(exchange.request.body, contentTypeOf(exchange.request.headers)) };
    const response = exchange.response === null
      ? null
      : { ...exchange.response, body: await slot(exchange.response.body, contentTypeOf(exchange.response.headers)) };
    exchanges.push({ ...exchange, request, response });
  }
  const finalResponse = capture.response === undefined
    ? undefined
    : { ...capture.response, body: await slot(capture.response.body, responseContentType) };

  let frameUpstream: CaptureFrame['upstream'];
  if (upstream !== undefined) {
    const { body } = upstream;
    if (body.type === 'stream') {
      const events = encodeJsonBody(validateDumpStreamEvents(body.events, `${context} upstream response events`));
      sections.push({ open: () => bytesToStream(events), byteLength: events.byteLength });
      frameUpstream = { ...upstream, body: { type: 'stream', byteLength: events.byteLength } };
    } else if (body.type === 'bytes') {
      const bytes: DumpWriteBody = { byteLength: body.body.byteLength, open: () => bytesToStream(body.body) };
      frameUpstream = { ...upstream, body: { type: 'bytes', body: await slot(bytes, contentTypeOf(upstream.headers)) } };
    } else {
      frameUpstream = { ...upstream, body: { type: 'none' } };
    }
  }

  const header = dumpCaptureFrameSchema.parse({
    capture: { exchanges, ...(finalResponse === undefined ? {} : { response: finalResponse }) },
    ...(frameUpstream === undefined ? {} : { upstream: frameUpstream }),
  });
  return iterableToStream(frameChunks(header, sections));
};

export interface OpenedCaptureFrame {
  readonly hasUpstream: boolean;
  readonly renderCapture: () => AsyncGenerator<Uint8Array>;
  readonly renderUpstream: () => AsyncGenerator<Uint8Array>;
  readonly cancel: () => Promise<void>;
}

export const openCaptureFrame = async (stream: ReadableStream<Uint8Array>): Promise<OpenedCaptureFrame> => {
  const reader = new FramedByteReader(stream);
  let frame: CaptureFrame;
  try {
    frame = dumpCaptureFrameSchema.parse(JSON.parse(new TextDecoder().decode(await reader.readLine())));
  } catch (error) {
    await reader.cancel();
    throw error;
  }

  const body = (slot: { readonly encoding: 'utf8' | 'base64'; readonly byteLength: number }) =>
    renderBody(slot.encoding, reader.take(slot.byteLength));

  async function* renderCapture(): AsyncGenerator<Uint8Array> {
    yield text('{"exchanges":[');
    for (const [index, exchange] of frame.capture.exchanges.entries()) {
      const { request, response } = exchange;
      yield text(`${index === 0 ? '' : ','}{"upstreamId":${J(exchange.upstreamId)},"request":{"url":${J(request.url)},"method":${J(request.method)},"headers":${J(redactSensitiveHeaders(request.headers))},"body":`);
      yield* body(request.body);
      yield text('},"response":');
      if (response === null) {
        yield text('null');
      } else {
        yield text(`{"status":${J(response.status)},"headers":${J(redactSensitiveHeaders(response.headers))},"body":`);
        yield* body(response.body);
        yield text(`,"complete":${J(response.complete)},"error":${J(response.error)}}`);
      }
      yield text(`,"error":${J(exchange.error)}}`);
    }
    yield text(']');
    if (frame.capture.response !== undefined) {
      yield text(',"response":{"body":');
      yield* body(frame.capture.response.body);
      yield text(`,"complete":${J(frame.capture.response.complete)},"error":${J(frame.capture.response.error)}}`);
    }
    yield text('}');
  }

  async function* renderUpstream(): AsyncGenerator<Uint8Array> {
    const { upstream } = frame;
    if (upstream === undefined) throw new Error('dump capture frame has no upstream view');
    yield text(`{"status":${J(upstream.status)},"headers":${J(redactSensitiveHeaders(upstream.headers))},"body":`);
    if (upstream.body.type === 'stream') {
      yield text('{"type":"stream","events":');
      yield* reader.take(upstream.body.byteLength);
      yield text('}');
    } else if (upstream.body.type === 'bytes') {
      yield text('{"type":"bytes","body":');
      yield* body(upstream.body.body);
      yield text('}');
    } else {
      yield text('{"type":"none"}');
    }
    yield text('}');
  }

  return {
    hasUpstream: frame.upstream !== undefined,
    renderCapture,
    renderUpstream,
    cancel: () => reader.cancel(),
  };
};
