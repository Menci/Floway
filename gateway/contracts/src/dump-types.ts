// Per-API-key request-dump types. Two shapes split by lifecycle:
//
//   - the write shape (`DumpWrite*`) carries small raw byte buffers in memory
//     or large bodies already streamed through gzip into staged FileStore
//     objects (`DumpRequestBody` for the inbound request slot and
//     `DumpBlobBody` for multi-blob capture entries);
//   - the wire shape (`Dump*`, with `body: DumpBody`) is the JSON-friendly
//     view the control plane streams to the dashboard.
//
// `DumpMetadata` and `DumpStreamEvent` are body-free and shared verbatim.

import type { z } from 'zod';

import type {
  dumpCaptureSchema,
  dumpErrorSchema,
  dumpMetadataSchema,
  dumpStreamEventSchema,
  dumpTargetApiSchema,
  dumpUpstreamRefSchema,
} from './dump-schemas.ts';

export type DumpRecordId = string;
export type DumpTargetApi = z.infer<typeof dumpTargetApiSchema>;
export type DumpCapture = z.infer<typeof dumpCaptureSchema>;

export type DumpUpstreamRef = z.infer<typeof dumpUpstreamRefSchema>;

// What went wrong on a failed turn. Either a categorized api-error envelope
// (`'upstream'` for a remote non-2xx or `'gateway'` for a locally synthesized
// error) or an uncategorized failure (thrown exceptions, mid-stream error
// events, downstream cancels, write errors) carrying its one-line reason text.
// The categorized form stores no status — `DumpMetadata.status` already does.
export type DumpErrorMeta = z.infer<typeof dumpErrorSchema>;

export type DumpMetadata = z.infer<typeof dumpMetadataSchema>;

// Canonical protocol frame recorded by encoding stages for dump-enabled keys.
// Stored as ProtocolFrame (not the SSE-serialized form) so the dashboard's
// cold fold can run `collectXProtocolEventsToResult` and derive the SSE wire
// view on demand via `XProtocolFrameToSSEFrame`.
//
// `unknown` for the event payload because the storage layer is protocol-
// agnostic — the dashboard dispatches the right per-protocol serializer
// based on `meta.path`.
export type DumpStreamEvent = z.infer<typeof dumpStreamEventSchema>;

// --- Write shape (in-process, never serialized) ---

// Inbound request dump body: small raw bytes in memory or a large body already
// streamed through gzip into a staged `dump-request` FileStore object.
export type DumpRequestBody =
  | {
    readonly kind: 'bytes';
    readonly bytes: Uint8Array;
    readonly encoding?: DumpBody['encoding'];
  }
  | {
    readonly kind: 'spilled';
    readonly fileKey: string;
    readonly byteLength: number;
    readonly encoding: DumpBody['encoding'];
  };

// Captured exchange or response dump body: small raw bytes in memory or a
// large body streamed through gzip into a staged `dump-blob` owned via
// `dump_record_blobs`.
export type DumpBlobBody =
  | {
    readonly kind: 'bytes';
    readonly bytes: Uint8Array;
    readonly encoding?: DumpBody['encoding'];
  }
  | {
    readonly kind: 'spilled';
    readonly fileKey: string;
    readonly blobIndex: number;
    readonly byteLength: number;
    readonly encoding: DumpBody['encoding'];
  };

type DumpCaptureExchange = DumpCapture['exchanges'][number];
type DumpCaptureResponse = NonNullable<DumpCaptureExchange['response']>;

export type DumpWriteExchange = Omit<DumpCaptureExchange, 'request' | 'response'> & {
  request: Omit<DumpCaptureExchange['request'], 'body'> & { body: DumpBlobBody };
  response: (Omit<DumpCaptureResponse, 'body'> & { body: DumpBlobBody }) | null;
};

export interface DumpWriteCapture {
  exchanges: DumpWriteExchange[];
  response?: Omit<NonNullable<DumpCapture['response']>, 'body'> & { body: DumpBlobBody };
}

interface DumpWriteRequest {
  method: string;
  path: string;
  headers: Array<[string, string]>;
  body: DumpRequestBody;
}

export type StoredDumpResponseBody =
  | { type: 'stream'; events: DumpStreamEvent[] }
  | { type: 'bytes'; body: Uint8Array }
  | { type: 'none' };

export type StoredDumpUpstreamBody =
  | { type: 'stream'; events: DumpStreamEvent[] }
  | { type: 'bytes'; body: DumpBlobBody }
  | { type: 'none' };

// The pre-translation (target-protocol) view of what the upstream returned.
// Present only for turns that traversed cross-protocol translation
// and only when the inner attempt produced events or an upstream api-error.
// Native turns and gateway-synthesized errors have no upstream view.
export interface StoredDumpUpstreamResponse {
  status: number | null;
  headers: Array<[string, string]>;
  body: StoredDumpUpstreamBody;
}

export interface StoredDumpResponse {
  status: number | null;
  headers: Array<[string, string]>;
  body: StoredDumpResponseBody;
  // Parallel pre-translation upstream body. Absent on native turns and on
  // records written before this field existed. Named `upstream` here (the
  // response body — what the upstream sent before Floway translated it)
  // independently of `DumpMetadata.upstream` (a provider identity); the two
  // live on different objects.
  readonly upstream?: StoredDumpUpstreamResponse;
}

export type DumpWriteRecord = {
  capture?: DumpWriteCapture;
  meta: DumpMetadata;
  request: DumpWriteRequest;
  response: StoredDumpResponse;
};

// --- Wire shape (serialized JSON over the dashboard's control plane) ---

// `utf8` is chosen from the upstream content-type, with a UTF-8-fatal
// fallback to `base64` when a textual content-type carried non-UTF-8 bytes.
// JSON cannot carry `Uint8Array` directly, so this discriminator lives at
// the HTTP boundary and nowhere else.
export type DumpBody =
  | { encoding: 'utf8'; data: string }
  | { encoding: 'base64'; data: string };

export type DumpResponseBody =
  | { type: 'stream'; events: DumpStreamEvent[] }
  | { type: 'bytes'; body: DumpBody }
  | { type: 'none' };

export interface DumpUpstreamResponse {
  status: number | null;
  headers: Array<[string, string]>;
  body: DumpResponseBody;
}

export type DumpRecord = {
  capture?: DumpCapture;
  meta: DumpMetadata;
  request: {
    method: string;
    path: string;
    headers: Array<[string, string]>;
    body: DumpBody;
  };
  response: {
    status: number | null;
    headers: Array<[string, string]>;
    body: DumpResponseBody;
    readonly upstream?: DumpUpstreamResponse;
  };
};
