import { z } from 'zod';

import { UPSTREAM_KIND_PATTERN } from '@floway-dev/upstream-shared';

export const dumpErrorSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.enum(['upstream', 'gateway']) }).strict(),
  z.object({ kind: z.literal('failed'), reason: z.string() }).strict(),
]);

export const dumpUpstreamRefSchema = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.string().regex(UPSTREAM_KIND_PATTERN, 'Invalid upstream kind'),
  hue: z.number(),
}).strict();

export const dumpTargetApiSchema = z.enum([
  'anthropicMessages',
  'geminiGenerateContent',
  'openaiResponses',
  'openaiChatCompletions',
  'openaiImagesGenerations',
  'openaiImagesEdits',
]);

export const dumpMetadataSchema = z.object({
  id: z.string(),
  startedAt: z.number(),
  completedAt: z.number(),
  method: z.string(),
  path: z.string(),
  status: z.number().nullable(),
  upstream: dumpUpstreamRefSchema.nullable(),
  model: z.string().nullable(),
  inputTokens: z.number().nullable(),
  outputTokens: z.number().nullable(),
  requestBytes: z.number(),
  responseBytes: z.number(),
  durationMs: z.number(),
  // Time to first token in milliseconds. Null on non-streaming responses,
  // turns failed before any output token arrived, prewarm answers, and
  // records written before this field was introduced.
  ttftMs: z.number().nullish(),
  error: dumpErrorSchema.nullable(),
  // The target protocol a translated turn spoke to its upstream. Null on
  // native turns (no translation) and on records written before this field.
  // `.nullish()` so old `meta_json` rows missing the key still parse.
  targetApi: dumpTargetApiSchema.nullish(),
  // Set to `true` when the client disconnected or hard-interrupted the turn
  // while the upstream attempt continued in the background for metering;
  // omitted otherwise.
  clientDisconnected: z.boolean().exactOptional(),
}).strict();

export const persistedDumpMetadataSchema = dumpMetadataSchema.omit({ upstream: true });

export const dumpHeadersSchema = z.array(z.tuple([z.string(), z.string()]));

export const dumpBodyDescriptorSchema = z.object({
  key: z.string(),
  type: z.enum(['bytes', 'events', 'capture']),
  encoding: z.enum(['utf8', 'base64']).exactOptional(),
}).strict();

const dumpProtocolFrameSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('event'), event: z.unknown() }).strict(),
  z.object({ type: z.literal('done') }).strict(),
]);

export const dumpStreamEventSchema = z.object({
  frame: dumpProtocolFrameSchema,
  ts: z.number(),
}).strict();

export const dumpStreamEventsSchema = z.array(dumpStreamEventSchema);

const rawBodySchema = z.object({
  encoding: z.enum(['utf8', 'base64']),
  data: z.string(),
}).strict();

// A body stored inside a capture JSON document: small bodies live inline as
// `DumpBody`, while large bodies spilled during flight reference their own
// gzipped file key owned via `dump_record_blobs`.
const storedCaptureBodySchema = z.union([
  rawBodySchema,
  z.object({
    fileKey: z.string().min(1),
    encoding: z.enum(['utf8', 'base64']),
  }).strict(),
]);

const captureSchema = <TBody extends z.ZodType>(bodySchema: TBody) => {
  const rawCaptureSchema = z.object({
    body: bodySchema,
    complete: z.boolean(),
    error: z.string().nullable(),
  }).strict();
  return z.object({
    exchanges: z.array(z.object({
      upstreamId: z.string(),
      request: z.object({
        url: z.string(),
        method: z.string(),
        headers: dumpHeadersSchema,
        body: bodySchema,
      }).strict(),
      response: rawCaptureSchema.extend({ status: z.number(), headers: dumpHeadersSchema }).nullable(),
      error: z.string().nullable(),
    }).strict()),
    response: rawCaptureSchema.exactOptional(),
  }).strict();
};

export const dumpCaptureSchema = captureSchema(rawBodySchema);

// Stored capture JSON persisted inside `response_upstream_body_descriptor`:
// small bodies live inline while large bodies reference standalone gzipped
// blobs owned via `dump_record_blobs`.
export const dumpStoredCaptureSchema = z.object({
  capture: captureSchema(storedCaptureBodySchema),
  upstream: z.object({
    status: z.number().nullable(),
    headers: dumpHeadersSchema,
    body: z.discriminatedUnion('type', [
      z.object({ type: z.literal('stream'), events: dumpStreamEventsSchema }).strict(),
      z.object({ type: z.literal('bytes'), body: storedCaptureBodySchema }).strict(),
      z.object({ type: z.literal('none') }).strict(),
    ]),
  }).strict().exactOptional(),
}).strict();

export const dumpBrokerFrameSchema = z.object({
  event: z.literal('appended'),
  data: dumpMetadataSchema,
}).strict();
