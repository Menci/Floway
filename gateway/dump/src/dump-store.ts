import {
  createDumpSpillSession,
  type BlobSpillTarget,
  type RequestSpillTarget,
} from './body-writer.ts';
import { renderDumpRecordWire, type StoredBodySource } from './record-wire.ts';
import {
  decodeDumpBodyDescriptor,
  decodeDumpHeaders,
  decodePersistedDumpMetadata,
  decodeStoredCapture,
  encodeDumpBodyDescriptor,
  encodeDumpHeaders,
  encodePersistedDumpMetadata,
  validateDumpStreamEvents,
  validateStoredCapture,
  type DumpBodyDescriptor,
  type StoredDumpCapture,
} from './storage-codec.ts';
import {
  DEFAULT_DUMP_SPILL_THRESHOLD_BYTES,
  type DumpListOptions,
  type DumpSpillSession,
  type DumpStore,
} from './store-contract.ts';
import {
  bytesToStream,
  iterableToStream,
  jsonToStream,
  readStreamBytes,
} from './stream.ts';
import { contentTypeOf, detectBytesEncoding, encodeInlineDumpBody } from './wire.ts';
import type {
  DumpBlobBody,
  DumpMetadata,
  DumpRecordId,
  DumpUpstreamRef,
  DumpWriteRecord,
} from '@floway-dev/gateway-contracts';
import {
  parseUpstreamHue,
  parseUpstreamKind,
  SPILLED_FILE_STAGE_GRACE_MS,
} from '@floway-dev/gateway-repo';
import {
  createGunzipTransform,
  createGzipTransform,
  type FileStore,
  type SqlDatabase,
} from '@floway-dev/platform';

// Bodies live at `dumps/v1/{keyId}/{YYYYMMDDHH}/{recordId}-{uniqueSuffix}.{req|resp|resp.up|blob.N}.gz`.
// The hour segment remains useful for operator inspection; lifecycle and
// collection are driven by the shared `spilled_files` registry (`dump_records`
// and `dump_record_blobs` triggers).

const DUMP_FILE_PREFIX = 'dumps/v1/';
const HOUR_MS = 60 * 60 * 1000;
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

interface DumpRow {
  id: string;
  upstream_id: string | null;
  upstream_name: string | null;
  upstream_kind: string | null;
  upstream_hue: number | null;
  meta_json: string;
  request_headers_json: string;
  response_headers_json: string | null;
  request_body_descriptor: string | null;
  response_body_descriptor: string | null;
  response_upstream_body_descriptor: string | null;
}

type StoredCaptureBody = StoredDumpCapture['capture']['exchanges'][number]['request']['body'];

// A null `upstream_id` means no upstream was identified at capture time
// (auth/validation reject, no candidate matched); a non-null id with a null
// joined `upstream_name` means the referenced upstream was since deleted.
// `upstreams.name`/`provider` are NOT NULL so checking name alone suffices.
// Kind and hue are both validated at read time via the shared
// `@floway-dev/gateway-repo` helpers — the write path already rejects bad values, but
// a manual DB edit / migration slip would otherwise poison every read that
// renders the badge. Same policy the SQL repo's own hydrator uses.
const hydrateUpstream = (row: Pick<DumpRow, 'upstream_id' | 'upstream_name' | 'upstream_kind' | 'upstream_hue'>): DumpUpstreamRef | null => {
  if (row.upstream_id === null || row.upstream_name === null) return null;
  return {
    id: row.upstream_id,
    name: row.upstream_name,
    kind: parseUpstreamKind(row.upstream_id, row.upstream_kind),
    hue: parseUpstreamHue(row.upstream_id, row.upstream_hue),
  };
};

const hourBucket = (ms: number): string => {
  const date = new Date(Math.floor(ms / HOUR_MS) * HOUR_MS);
  const y = date.getUTCFullYear().toString().padStart(4, '0');
  const m = (date.getUTCMonth() + 1).toString().padStart(2, '0');
  const d = date.getUTCDate().toString().padStart(2, '0');
  const h = date.getUTCHours().toString().padStart(2, '0');
  return `${y}${m}${d}${h}`;
};

const bodyPath = (keyId: string, bucket: string, recordId: string, side: 'req' | 'resp' | 'resp.up'): string =>
  `${DUMP_FILE_PREFIX}${keyId}/${bucket}/${recordId}-${crypto.randomUUID()}.${side}.gz`;

const blobPath = (keyId: string, bucket: string, recordId: string, blobIndex: number): string =>
  `${DUMP_FILE_PREFIX}${keyId}/${bucket}/${recordId}-${crypto.randomUUID()}.blob.${blobIndex}.gz`;

const putGzipStream = async (
  files: FileStore,
  key: string,
  rawStream: ReadableStream<Uint8Array>,
): Promise<void> => {
  await files.putStream(key, rawStream.pipeThrough(createGzipTransform()));
};

const putRawBody = async (
  files: FileStore,
  key: string,
  rawBytes: Uint8Array,
  type: DumpBodyDescriptor['type'],
  encoding?: DumpBodyDescriptor['encoding'],
): Promise<DumpBodyDescriptor> => {
  await putGzipStream(files, key, bytesToStream(rawBytes));
  return encoding === undefined ? { key, type } : { key, type, encoding };
};

const putJsonBody = async (
  files: FileStore,
  key: string,
  value: unknown,
  type: DumpBodyDescriptor['type'],
): Promise<DumpBodyDescriptor> => {
  await putGzipStream(files, key, jsonToStream(value));
  return { key, type };
};

const fetchGzipStream = async (
  files: FileStore,
  fileKey: string,
): Promise<ReadableStream<Uint8Array>> => {
  const gzStream = await files.getStream(fileKey);
  if (!gzStream) throw new Error(`dump body missing for key=${fileKey}`);
  return gzStream.pipeThrough(createGunzipTransform());
};

const collectMaxBlobIndex = (record: DumpWriteRecord): number => {
  let max = -1;
  const observe = (body: DumpBlobBody | undefined) => {
    if (body?.kind === 'spilled' && body.blobIndex > max) {
      max = body.blobIndex;
    }
  };
  if (record.capture !== undefined) {
    for (const exchange of record.capture.exchanges) {
      observe(exchange.request.body);
      observe(exchange.response?.body);
    }
    observe(record.capture.response?.body);
  }
  if (record.response.upstream?.body.type === 'bytes') {
    observe(record.response.upstream.body.body);
  }
  return max;
};

export interface FileDumpStoreOptions {
  readonly spillThresholdBytes?: number;
}

export class FileDumpStore implements DumpStore {
  private readonly spillThresholdBytes: number;

  constructor(
    private readonly db: SqlDatabase,
    private readonly files: FileStore,
    options: FileDumpStoreOptions = {},
  ) {
    this.spillThresholdBytes = options.spillThresholdBytes ?? DEFAULT_DUMP_SPILL_THRESHOLD_BYTES;
  }

  private async stageSingleSpilledFile(
    fileKey: string,
    ownerKind: string,
    ownerKey: string,
  ): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO spilled_files (file_key, owner_kind, owner_key, state, collect_after)
         VALUES (?, ?, ?, 'staged', ?)`,
      )
      .bind(fileKey, ownerKind, ownerKey, Date.now() + SPILLED_FILE_STAGE_GRACE_MS)
      .run();
  }

  // Retires and deletes a file ONLY if it is still `staged` (never touching
  // files already adopted into `owned` by `put()`).
  private async releaseStagedSpilledFile(fileKey: string): Promise<void> {
    const retired = await this.db
      .prepare(
        `UPDATE spilled_files
         SET state = 'retired', collect_after = 0
         WHERE file_key = ? AND state = 'staged' AND claim_token IS NULL
         RETURNING file_key`,
      )
      .bind(fileKey)
      .first<{ file_key: string }>();
    if (retired === null) return;
    try {
      await this.files.deleteKeys([fileKey]);
      await this.db
        .prepare(
          `DELETE FROM spilled_files
           WHERE file_key = ? AND state = 'retired' AND claim_token IS NULL`,
        )
        .bind(fileKey)
        .run();
    } catch {
      // Already retired with collect_after = 0; scheduled sweep will collect.
    }
  }

  createSession(keyId: string, recordId: DumpRecordId, startedAt: number): DumpSpillSession {
    const bucket = hourBucket(startedAt);
    const stagedKeys: string[] = [];
    let nextBlobIndex = 0;

    const allocateRequestSpill = (): RequestSpillTarget => {
      const fileKey = bodyPath(keyId, bucket, recordId, 'req');
      const ownerKey = JSON.stringify([keyId, recordId]);
      return {
        fileKey,
        start: async rawStream => {
          await this.stageSingleSpilledFile(fileKey, 'dump-request', ownerKey);
          stagedKeys.push(fileKey);
          try {
            await putGzipStream(this.files, fileKey, rawStream);
          } catch (error) {
            await this.releaseStagedSpilledFile(fileKey).catch(() => {});
            throw error;
          }
        },
      };
    };

    const allocateBlobSpill = (): BlobSpillTarget => {
      const blobIndex = nextBlobIndex;
      nextBlobIndex += 1;
      const fileKey = blobPath(keyId, bucket, recordId, blobIndex);
      const ownerKey = JSON.stringify([keyId, recordId, blobIndex]);
      return {
        fileKey,
        blobIndex,
        start: async rawStream => {
          await this.stageSingleSpilledFile(fileKey, 'dump-blob', ownerKey);
          stagedKeys.push(fileKey);
          try {
            await putGzipStream(this.files, fileKey, rawStream);
          } catch (error) {
            await this.releaseStagedSpilledFile(fileKey).catch(() => {});
            throw error;
          }
        },
      };
    };

    return createDumpSpillSession({
      spillThresholdBytes: this.spillThresholdBytes,
      allocateRequestSpill,
      allocateBlobSpill,
      onDiscard: async () => {
        const keys = stagedKeys.splice(0);
        await Promise.allSettled(keys.map(key => this.releaseStagedSpilledFile(key)));
      },
    });
  }

  async put(keyId: string, record: DumpWriteRecord): Promise<void> {
    const bucket = hourBucket(record.meta.completedAt);
    const requestBody = record.request.body;
    const preSpilledRequest = requestBody.kind === 'spilled' && requestBody.byteLength > 0 ? requestBody : null;
    const requestFileKey = preSpilledRequest !== null
      ? null
      : requestBody.kind === 'bytes' && requestBody.bytes.byteLength > 0
        ? bodyPath(keyId, bucket, record.meta.id, 'req')
        : null;
    const responseFileKey = record.response.body.type === 'bytes' && record.response.body.body.byteLength === 0
      ? null
      : record.response.body.type === 'none'
        ? null
        : bodyPath(keyId, bucket, record.meta.id, 'resp');
    const upstream = record.response.upstream;
    const upstreamBody = upstream?.body;
    const upstreamIsEmptyBytes = upstreamBody?.type === 'bytes'
      && (upstreamBody.body.kind === 'bytes' ? upstreamBody.body.bytes.byteLength === 0 : upstreamBody.body.byteLength === 0);
    const upstreamFileKey = record.capture !== undefined
      ? bodyPath(keyId, bucket, record.meta.id, 'resp.up')
      : upstreamBody === undefined || upstreamBody.type === 'none' || upstreamIsEmptyBytes
        ? null
        : bodyPath(keyId, bucket, record.meta.id, 'resp.up');

    const staged = [
      ...(requestFileKey === null ? [] : [{ fileKey: requestFileKey, ownerKind: 'dump-request' }]),
      ...(responseFileKey === null ? [] : [{ fileKey: responseFileKey, ownerKind: 'dump-response' }]),
      ...(upstreamFileKey === null ? [] : [{ fileKey: upstreamFileKey, ownerKind: 'dump-response-upstream' }]),
    ];
    if (staged.length > 0) {
      await this.db
        .prepare(
          `INSERT INTO spilled_files (file_key, owner_kind, owner_key, state, collect_after)
           SELECT
             json_extract(value, '$.fileKey'),
             json_extract(value, '$.ownerKind'),
             json_array(?, ?),
             'staged',
             ?
           FROM json_each(?)`,
        )
        .bind(keyId, record.meta.id, Date.now() + SPILLED_FILE_STAGE_GRACE_MS, JSON.stringify(staged))
        .run();
    }

    let requestDescriptor: DumpBodyDescriptor | null = null;
    if (preSpilledRequest !== null) {
      requestDescriptor = { key: preSpilledRequest.fileKey, type: 'bytes', encoding: preSpilledRequest.encoding };
    } else if (requestFileKey !== null && requestBody.kind === 'bytes') {
      const encoding = requestBody.encoding ?? detectBytesEncoding(requestBody.bytes, contentTypeOf(record.request.headers));
      requestDescriptor = await putRawBody(this.files, requestFileKey, requestBody.bytes, 'bytes', encoding);
    }

    let responseDescriptor: DumpBodyDescriptor | null = null;
    if (record.response.body.type === 'bytes') {
      if (record.response.body.body.byteLength > 0) {
        const encoding = detectBytesEncoding(record.response.body.body, contentTypeOf(record.response.headers));
        responseDescriptor = await putRawBody(this.files, responseFileKey!, record.response.body.body, 'bytes', encoding);
      }
    } else if (record.response.body.type === 'stream') {
      const validated = validateDumpStreamEvents(record.response.body.events, `dump record ${record.meta.id} response events`);
      responseDescriptor = await putJsonBody(this.files, responseFileKey!, validated, 'events');
    }

    const blobsToAdopt = new Map<string, number>();
    let nextDirectBlobIndex = collectMaxBlobIndex(record) + 1;

    const encodeCaptureBody = async (
      body: DumpBlobBody,
      contentType: string,
    ): Promise<StoredCaptureBody> => {
      if (body.kind === 'spilled') {
        blobsToAdopt.set(body.fileKey, body.blobIndex);
        return { fileKey: body.fileKey, encoding: body.encoding };
      }
      const encoding = body.encoding ?? detectBytesEncoding(body.bytes, contentType);
      if (body.bytes.byteLength >= this.spillThresholdBytes) {
        const blobIndex = nextDirectBlobIndex;
        nextDirectBlobIndex += 1;
        const fileKey = blobPath(keyId, bucket, record.meta.id, blobIndex);
        await this.stageSingleSpilledFile(fileKey, 'dump-blob', JSON.stringify([keyId, record.meta.id, blobIndex]));
        await putGzipStream(this.files, fileKey, bytesToStream(body.bytes));
        blobsToAdopt.set(fileKey, blobIndex);
        return { fileKey, encoding };
      }
      return encodeInlineDumpBody(body.bytes, encoding);
    };

    let upstreamDescriptor: DumpBodyDescriptor | null = null;
    if (record.capture !== undefined) {
      const exchanges = [];
      for (const exchange of record.capture.exchanges) {
        const reqBody = await encodeCaptureBody(exchange.request.body, contentTypeOf(exchange.request.headers));
        const res = exchange.response === null
          ? null
          : {
              ...exchange.response,
              body: await encodeCaptureBody(exchange.response.body, contentTypeOf(exchange.response.headers)),
            };
        exchanges.push({
          ...exchange,
          request: { ...exchange.request, body: reqBody },
          response: res,
        });
      }
      const finalResponse = record.capture.response === undefined
        ? undefined
        : {
            ...record.capture.response,
            body: await encodeCaptureBody(record.capture.response.body, contentTypeOf(record.response.headers)),
          };

      let storedUpstream: StoredDumpCapture['upstream'];
      if (upstream !== undefined) {
        if (upstream.body.type === 'stream') {
          storedUpstream = {
            ...upstream,
            body: {
              type: 'stream',
              events: validateDumpStreamEvents(upstream.body.events, `dump record ${record.meta.id} upstream response events`),
            },
          };
        } else if (upstream.body.type === 'bytes') {
          storedUpstream = {
            ...upstream,
            body: {
              type: 'bytes',
              body: await encodeCaptureBody(upstream.body.body, contentTypeOf(upstream.headers)),
            },
          };
        } else {
          storedUpstream = { ...upstream, body: { type: 'none' } };
        }
      }

      const storedCapture = validateStoredCapture({
        capture: { exchanges, ...(finalResponse === undefined ? {} : { response: finalResponse }) },
        ...(storedUpstream === undefined ? {} : { upstream: storedUpstream }),
      }, `dump record ${record.meta.id} capture`);
      upstreamDescriptor = await putJsonBody(this.files, upstreamFileKey!, storedCapture, 'capture');
    } else if (upstreamBody !== undefined && upstreamFileKey !== null) {
      if (upstreamBody.type === 'bytes') {
        if (upstreamBody.body.kind === 'spilled') {
          throw new Error(`Standalone upstream body cannot reference a capture blob: ${upstreamBody.body.fileKey}`);
        }
        const encoding = upstreamBody.body.encoding ?? detectBytesEncoding(upstreamBody.body.bytes, contentTypeOf(upstream!.headers));
        upstreamDescriptor = await putRawBody(this.files, upstreamFileKey, upstreamBody.body.bytes, 'bytes', encoding);
      } else if (upstreamBody.type === 'stream') {
        const validated = validateDumpStreamEvents(upstreamBody.events, `dump record ${record.meta.id} upstream response events`);
        upstreamDescriptor = await putJsonBody(this.files, upstreamFileKey, validated, 'events');
      }
    }

    // Files before row — a partial failure leaves orphan files the sweep
    // collects, never an orphan row whose detail fetch would 404.
    const insertRecord = this.db.prepare(
      `INSERT INTO dump_records
       (key_id, id, created_at, upstream_id, meta_json, request_headers_json, response_headers_json, request_body_descriptor, response_body_descriptor, response_upstream_body_descriptor)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      keyId,
      record.meta.id,
      record.meta.completedAt,
      record.meta.upstream?.id ?? null,
      encodePersistedDumpMetadata(record.meta, `dump record ${record.meta.id} metadata`),
      encodeDumpHeaders(record.request.headers, `dump record ${record.meta.id} request headers`),
      record.response.body.type === 'none'
        ? null
        : encodeDumpHeaders(record.response.headers, `dump record ${record.meta.id} response headers`),
      requestDescriptor === null
        ? null
        : encodeDumpBodyDescriptor(requestDescriptor, `dump record ${record.meta.id} request body descriptor`),
      responseDescriptor === null
        ? null
        : encodeDumpBodyDescriptor(responseDescriptor, `dump record ${record.meta.id} response body descriptor`),
      upstreamDescriptor === null
        ? null
        : encodeDumpBodyDescriptor(upstreamDescriptor, `dump record ${record.meta.id} upstream response body descriptor`),
    );

    if (blobsToAdopt.size === 0) {
      await insertRecord.run();
      return;
    }

    const blobRows = [...blobsToAdopt.entries()].map(([fileKey, blobIndex]) => ({ fileKey, blobIndex }));
    const insertBlobs = this.db.prepare(
      `INSERT INTO dump_record_blobs (key_id, record_id, blob_index, file_key)
       SELECT ?, ?, json_extract(value, '$.blobIndex'), json_extract(value, '$.fileKey')
       FROM json_each(?)`,
    ).bind(keyId, record.meta.id, JSON.stringify(blobRows));

    if (this.db.batch !== undefined) {
      await this.db.batch([insertRecord, insertBlobs]);
    } else {
      await insertRecord.run();
      await insertBlobs.run();
    }
  }

  async list(keyId: string, opts: DumpListOptions): Promise<DumpMetadata[]> {
    const beforeId = opts.before ?? null;
    const beforeRow = beforeId !== null
      ? await this.db.prepare(
          'SELECT created_at FROM dump_records WHERE key_id = ? AND id = ?',
        ).bind(keyId, beforeId).first<{ created_at: number }>()
      : null;
    if (beforeId !== null && beforeRow === null) return [];
    const beforeTs = beforeRow?.created_at ?? null;

    // Newest-first with a compound (created_at, id) cursor so rows sharing a
    // millisecond still page deterministically — ULID lex order matches
    // creation order within the ms.
    const select
      = 'SELECT d.id, d.meta_json, d.upstream_id, u.name AS upstream_name, u.kind AS upstream_kind, u.hue AS upstream_hue '
      + 'FROM dump_records d LEFT JOIN upstreams u ON u.id = d.upstream_id '
      + 'JOIN api_keys k ON k.id = d.key_id AND k.deleted_at IS NULL AND k.dump_retention_seconds IS NOT NULL ';
    const conditions = ['d.key_id = ?', 'd.created_at >= ? - k.dump_retention_seconds * 1000'];
    const parameters: (string | number)[] = [keyId, Date.now()];
    if (beforeTs !== null) {
      conditions.push('(d.created_at < ? OR (d.created_at = ? AND d.id < ?))');
      parameters.push(beforeTs, beforeTs, beforeId!);
    }
    if (opts.failures) conditions.push("(json_type(d.meta_json, '$.error') != 'null' OR json_extract(d.meta_json, '$.status') >= 400 OR json_extract(d.meta_json, '$.clientDisconnected') = 1)");
    if (opts.q) {
      conditions.push(`instr(lower(d.id || ' ' || coalesce(json_extract(d.meta_json, '$.path'), '') || ' ' || coalesce(json_extract(d.meta_json, '$.model'), '') || ' ' || coalesce(u.name, '') || ' ' || coalesce(json_extract(d.meta_json, '$.status'), '') || ' ' || coalesce(json_extract(d.meta_json, '$.error.reason'), json_extract(d.meta_json, '$.error.kind'), '')), lower(?)) > 0`);
      parameters.push(opts.q);
    }
    const stmt = this.db.prepare(`${select} WHERE ${conditions.join(' AND ')} ORDER BY d.created_at DESC, d.id DESC LIMIT ?`).bind(...parameters, opts.limit);
    const { results } = await stmt.all<Pick<DumpRow, 'id' | 'meta_json' | 'upstream_id' | 'upstream_name' | 'upstream_kind' | 'upstream_hue'>>();
    return results.map(row => ({
      ...decodePersistedDumpMetadata(row.meta_json, `dump record ${row.id} metadata`),
      upstream: hydrateUpstream(row),
    }));
  }

  async openWireStream(keyId: string, recordId: DumpRecordId): Promise<ReadableStream<Uint8Array> | null> {
    const row = await this.db.prepare(
      'SELECT d.id, d.upstream_id, u.name AS upstream_name, u.kind AS upstream_kind, u.hue AS upstream_hue, '
      + 'd.meta_json, d.request_headers_json, d.response_headers_json, d.request_body_descriptor, d.response_body_descriptor, d.response_upstream_body_descriptor '
      + 'FROM dump_records d LEFT JOIN upstreams u ON u.id = d.upstream_id '
      + 'JOIN api_keys k ON k.id = d.key_id AND k.deleted_at IS NULL AND k.dump_retention_seconds IS NOT NULL '
      + 'WHERE d.key_id = ? AND d.id = ? AND d.created_at >= ? - k.dump_retention_seconds * 1000',
    ).bind(keyId, recordId, Date.now()).first<DumpRow>();
    if (!row) return null;

    const meta: DumpMetadata = {
      ...decodePersistedDumpMetadata(row.meta_json, `dump record ${recordId} metadata`),
      upstream: hydrateUpstream(row),
    };
    const bodyOf = (text: string | null, context: string) => {
      if (text === null) return null;
      const descriptor = decodeDumpBodyDescriptor(text, context);
      const source: StoredBodySource = {
        open: () => fetchGzipStream(this.files, descriptor.key),
        ...(descriptor.encoding === undefined ? {} : { encoding: descriptor.encoding }),
      };
      return { descriptor, source };
    };
    const requestBody = bodyOf(row.request_body_descriptor, `dump record ${recordId} request body descriptor`);
    const responseBody = bodyOf(row.response_body_descriptor, `dump record ${recordId} response body descriptor`);
    const upstreamBody = bodyOf(row.response_upstream_body_descriptor, `dump record ${recordId} upstream response body descriptor`);

    const requestHeaders = decodeDumpHeaders(row.request_headers_json, `dump record ${recordId} request headers`);
    // Headers are null iff the record has no response; a null descriptor with
    // headers is a legitimate empty-body response (nothing to gzip).
    const responseHeaders = row.response_headers_json === null
      ? null
      : decodeDumpHeaders(row.response_headers_json, `dump record ${recordId} response headers`);

    // Capture JSON holds only small inline bodies and file-key references for
    // large spilled blobs, so reading and validating it here surfaces missing
    // or corrupt capture files before streaming starts while keeping zero file
    // handles open before the consumer pulls.
    let storedCapture: StoredDumpCapture | null = null;
    if (upstreamBody?.descriptor.type === 'capture') {
      const captureBytes = await readStreamBytes(await upstreamBody.source.open());
      storedCapture = decodeStoredCapture(utf8Decoder.decode(captureBytes), `dump record ${recordId} capture`);
    }

    return iterableToStream(signal => renderDumpRecordWire({
      meta,
      requestHeaders,
      requestBody: requestBody?.source ?? null,
      responseHeaders,
      responseBody: responseBody === null
        ? null
        : { type: responseBody.descriptor.type === 'events' ? 'events' : 'bytes', ...responseBody.source },
      storedCapture,
      openBlob: key => fetchGzipStream(this.files, key),
      upstreamBody: upstreamBody === null || storedCapture !== null
        ? null
        : { type: upstreamBody.descriptor.type === 'events' ? 'events' : 'bytes', ...upstreamBody.source },
    }, signal));
  }

  async deleteExpiredBatch(keyId: string, now: number, limit: number): Promise<number> {
    // D1 derives meta.changes from total_changes(), so the dump retirement trigger
    // can add spilled_files writes. RETURNING counts only dump rows.
    // https://github.com/cloudflare/workerd/blob/0c0f9656d3f78c75a7dc011e0c17dd85e438b44c/src/cloudflare/internal/test/d1/d1-mock.js#L83-L131
    // https://www.sqlite.org/c3ref/total_changes.html
    // https://www.sqlite.org/lang_returning.html
    const active = await this.db
      .prepare(
        `DELETE FROM dump_records WHERE rowid IN (
           SELECT records.rowid
           FROM api_keys
           CROSS JOIN dump_records AS records
           WHERE api_keys.id = ?
             AND api_keys.deleted_at IS NULL
             AND api_keys.dump_retention_seconds IS NOT NULL
             AND records.key_id = api_keys.id
             AND records.created_at < ? - api_keys.dump_retention_seconds * 1000
           ORDER BY records.created_at, records.rowid
           LIMIT ?
         )
         RETURNING rowid`,
      )
      .bind(keyId, now, limit)
      .all<{ rowid: number }>();
    const activeDeleted = active.results.length;
    if (activeDeleted >= limit) return activeDeleted;
    // A null lookup key skips the dump index seek when retention is active.
    const inactive = await this.db
      .prepare(
        `DELETE FROM dump_records WHERE rowid IN (
           SELECT records.rowid FROM dump_records AS records
           WHERE records.key_id = (
             SELECT ? WHERE NOT EXISTS (
               SELECT 1 FROM api_keys
               WHERE api_keys.id = ?
                 AND api_keys.deleted_at IS NULL
                 AND api_keys.dump_retention_seconds IS NOT NULL
             )
           )
           ORDER BY records.created_at, records.rowid
           LIMIT ?
         )
         RETURNING rowid`,
      )
      .bind(keyId, keyId, limit - activeDeleted)
      .all<{ rowid: number }>();
    return activeDeleted + inactive.results.length;
  }

  async findOldestCreatedAt(keyId: string): Promise<number | null> {
    const row = await this.db
      .prepare('SELECT created_at FROM dump_records WHERE key_id = ? ORDER BY created_at LIMIT 1')
      .bind(keyId)
      .first<{ created_at: number }>();
    return row?.created_at ?? null;
  }
}
