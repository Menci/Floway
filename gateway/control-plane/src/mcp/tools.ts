import { z } from 'zod';

import {
  loadMonitoringOverviewIdentity,
  monitoringOverviewVisibility,
  shiftMonitoringHour,
} from '../shared/monitoring-overview.ts';
import { ownedKeyForUser } from '../shared/owned-key.ts';
import {
  usageUpstreamFromDimensionValue,
  type DumpCapture,
  type DumpMetadata,
  type DumpRecord,
  type UsageOverviewRecord,
} from '@floway-dev/gateway-contracts';
import { getDumpStore } from '@floway-dev/gateway-dump';
import { getRepo } from '@floway-dev/gateway-repo';
import { userFromContext, type AuthedContext } from '@floway-dev/gateway-runtime';
import { decodeForgivingBase64 } from '@floway-dev/json-shared';

// Every tool reads what the caller's own dashboard session could read: the
// upstream list and usage go through the same access checks, and request
// records are limited to the caller's own API keys.

export interface McpToolDependencies {
  readonly listUpstreams: (c: AuthedContext) => Promise<Response>;
}

type ToolResult = Record<string, unknown> & { readonly isError?: boolean };

interface McpTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
  readonly call: (c: AuthedContext, args: unknown) => Promise<ToolResult>;
}

const defineTool = <Schema extends z.ZodObject>(
  name: string,
  description: string,
  argsSchema: Schema,
  run: (c: AuthedContext, args: z.output<Schema>) => Promise<ToolResult>,
): McpTool => ({
  name,
  description,
  inputSchema: z.toJSONSchema(argsSchema, { io: 'input' }),
  // A tool result, not a protocol error, so the model can correct its call.
  // https://modelcontextprotocol.io/specification/2025-11-25/server/tools#error-handling
  call: async (c, args) => {
    const parsed = argsSchema.safeParse(args);
    return parsed.success ? await run(c, parsed.data) : { isError: true, error: z.prettifyError(parsed.error) };
  },
});

// A record holds whole request and response bodies. It is parsed in memory
// here, unlike the dashboard's streamed read, so an oversized one is refused.
const MAX_RECORD_BYTES = 16 * 1024 * 1024;
const MAX_EXCERPT_CHARS = 16_000;

const readRecord = async (stream: ReadableStream<Uint8Array>): Promise<DumpRecord | null> => {
  const decoder = new TextDecoder();
  let byteLength = 0;
  let json = '';
  for await (const chunk of stream) {
    byteLength += chunk.byteLength;
    if (byteLength > MAX_RECORD_BYTES) return null;
    json += decoder.decode(chunk, { stream: true });
  }
  return JSON.parse(json + decoder.decode()) as DumpRecord;
};

// Matches whole trailing words, so rate-limit headers that count tokens stay
// readable.
const isSecretName = (name: string): boolean =>
  /authorization$|cookie$|password$|secret$|(?:^|[-_])(?:key|token)$|apikey$/i.test(name);

const redactHeaders = (headers: ReadonlyArray<readonly [string, string]>) =>
  headers.map(([name, value]) => [name, isSecretName(name) ? '[redacted]' : value]);

// Gemini's native API accepts its key in the query string.
// https://ai.google.dev/gemini-api/docs/api-key
const redactUrl = (value: string): string => {
  const url = new URL(value);
  for (const name of new Set(url.searchParams.keys())) {
    if (isSecretName(name)) url.searchParams.set(name, '[redacted]');
  }
  return url.toString();
};

const errorText = ({ status, error, clientDisconnected }: DumpMetadata): string | null => {
  if (error?.kind === 'failed') return error.reason;
  if (error !== null) return `${error.kind} error`;
  if (status !== null && status >= 400) return `HTTP ${status}`;
  return clientDisconnected ? 'client disconnected' : null;
};

// Operator configuration and fields only the dashboard's list needs. Vendor
// fields such as quota snapshots pass through.
const OMITTED_UPSTREAM_FIELDS: ReadonlySet<string> = new Set([
  'config',
  'manual_models',
  'option_overrides',
  'option_defaults',
  'disabled_public_model_ids',
  'proxy_fallback_list',
  'model_prefix',
  'hue',
  'sort_order',
  'editLevel',
  'view',
  'reorderGroup',
]);

const usageRow = ({ requests, metrics, cost }: UsageOverviewRecord) => ({
  requests,
  tokens: Object.fromEntries(metrics.map(({ metric, quantity }) => [metric, quantity])),
  costUsd: cost,
});

export const createMcpTools = ({ listUpstreams }: McpToolDependencies): readonly McpTool[] => [
  defineTool(
    'list_upstreams',
    'List the upstreams you can view, in routing order, with enabled state, model catalog status, account state, and any quota snapshot. Credentials and configuration are left out.',
    z.strictObject({}),
    async c => {
      const upstreams = await (await listUpstreams(c)).json() as Array<Record<string, unknown>>;
      return {
        upstreams: upstreams.map(upstream =>
          Object.fromEntries(Object.entries(upstream).filter(([field]) => !OMITTED_UPSTREAM_FIELDS.has(field)))),
      };
    },
  ),
  defineTool(
    'list_requests',
    'List recent requests recorded for your API keys, newest first. Only keys with request logging enabled have records. Pass a record\'s keyId and id to get_request to see what the upstream answered.',
    z.strictObject({
      failures: z.boolean().default(true).describe('Return only failed requests'),
      keyId: z.string().exactOptional().describe('Limit the list to one API key'),
      search: z.string().trim().max(200).exactOptional().describe('Match a record ID, path, model, upstream, status, or error'),
      limit: z.number().int().min(1).max(100).default(20),
    }),
    async (c, { failures, keyId, search, limit }) => {
      const keys = (await getRepo().apiKeys.listByUserId(userFromContext(c).id))
        .filter(key => key.dumpRetentionSeconds !== null && (keyId === undefined || key.id === keyId));
      const records = await Promise.all(keys.map(async key =>
        (await getDumpStore().list(key.id, { limit, failures, q: search })).map(meta => ({ key, meta }))));
      return {
        requests: records.flat()
          .sort((left, right) => right.meta.completedAt - left.meta.completedAt)
          .slice(0, limit)
          .map(({ key, meta }) => ({
            id: meta.id,
            keyId: key.id,
            keyName: key.name,
            completedAt: new Date(meta.completedAt).toISOString(),
            path: meta.path,
            model: meta.model,
            upstream: meta.upstream?.name ?? null,
            status: meta.status,
            durationMs: meta.durationMs,
            error: errorText(meta),
          })),
      };
    },
  ),
  defineTool(
    'get_request',
    'Read one recorded request: its metadata, and for every upstream attempt the URL, status, headers, and the start of the response body. Credentials in headers and URLs are redacted; request bodies are left out.',
    z.strictObject({ keyId: z.string(), id: z.string() }),
    async (c, { keyId, id }) => {
      const key = await ownedKeyForUser(c, keyId);
      const stream = key === null ? null : await getDumpStore().openWireStream(key.id, id);
      if (stream === null) return { isError: true, error: 'Record not found' };
      const record = await readRecord(stream);
      if (record === null) return { isError: true, error: 'Record is too large to read here; open it in the dashboard' };

      // The attempts and the client's response share one budget, so a record
      // with many retries stays as small as a record with one.
      let remaining = MAX_EXCERPT_CHARS;
      const excerpt = (text: string) => {
        const shown = text.slice(0, remaining);
        remaining -= shown.length;
        return { text: shown, ...(shown.length < text.length ? { omittedChars: text.length - shown.length } : {}) };
      };
      const bodyExcerpt = ({ encoding, data }: DumpCapture['exchanges'][number]['request']['body']) => {
        if (encoding === 'utf8') return excerpt(data);
        const bytes = decodeForgivingBase64(data);
        try {
          // WebSocket frames carry no content type, so their text is stored
          // as base64.
          return excerpt(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
        } catch {
          return { binaryBytes: bytes.byteLength };
        }
      };

      const { meta, response, capture } = record;
      return {
        meta,
        attempts: capture?.exchanges.map(exchange => ({
          upstreamId: exchange.upstreamId,
          method: exchange.request.method,
          url: redactUrl(exchange.request.url),
          requestHeaders: redactHeaders(exchange.request.headers),
          error: exchange.error ?? exchange.response?.error ?? null,
          status: exchange.response?.status ?? null,
          responseHeaders: redactHeaders(exchange.response?.headers ?? []),
          response: exchange.response === null ? null : bodyExcerpt(exchange.response.body),
        })) ?? [],
        clientResponse: {
          status: response.status,
          headers: redactHeaders(response.headers),
          body: response.body.type === 'none' ? null
            : response.body.type === 'bytes' ? bodyExcerpt(response.body.body)
              : excerpt(JSON.stringify(response.body.events)),
        },
      };
    },
  ),
  defineTool(
    'summarize_usage',
    'Sum requests, tokens, and cost over the last hours, in total and by model and upstream, for the usage you can view.',
    z.strictObject({ hours: z.number().int().min(1).max(24 * 31).default(24) }),
    async (c, { hours }) => {
      const identity = await loadMonitoringOverviewIdentity(c);
      const { metadataVisibility } = monitoringOverviewVisibility(identity, false);
      const end = shiftMonitoringHour(new Date().toISOString().slice(0, 13), 1);
      const start = shiftMonitoringHour(end, -hours);
      const [overview] = await getRepo().usage.queryOverview({
        actorUserId: identity.actor.id,
        isAdmin: identity.actor.isAdmin,
        visibleUserIds: metadataVisibility.userIds,
        visibleUpstreams: metadataVisibility.upstreamIds,
        start,
        end,
        ownedKeysOnly: false,
        filters: { keyIds: [], userIds: [], models: [], upstreams: [] },
        bucket: 'all',
        hourlyBuckets: [],
      });
      const upstreamNames = new Map(identity.upstreams.map(({ id, name }) => [id, name]));
      const byRequests = (left: UsageOverviewRecord, right: UsageOverviewRecord) => right.requests - left.requests;
      return {
        start,
        end,
        total: overview?.axes.none.map(usageRow)[0] ?? null,
        models: overview?.axes.model.toSorted(byRequests).map(row => ({ model: row.group, ...usageRow(row) })) ?? [],
        upstreams: overview?.axes.upstream.toSorted(byRequests).map(row => {
          const upstreamId = usageUpstreamFromDimensionValue(row.group);
          return { upstreamId, name: upstreamNames.get(upstreamId ?? '') ?? null, ...usageRow(row) };
        }) ?? [],
      };
    },
  ),
];
