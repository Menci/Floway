import { isOllamaAccountProbeDue, refreshOllamaAccount } from '../../account-probe.ts';
import { parseOllamaUpstreamConfig, type OllamaUpstreamConfig } from '../../config.ts';
import { readOllamaUpstreamState } from '../../state.ts';
import { isOllamaUsageEnabled, isOllamaUsageProbeDue, refreshOllamaUsageProbe } from '../../usage-probe.ts';
import {
  required,
  type PickSpec,
  type Result,
  type Space,
  type StageScope,
  type Step,
} from '@floway-dev/pipeline';
import {
  UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
  UPSTREAM_CLOSED_REQUEST,
  UPSTREAM_OP_SLUG,
  upstreamOpSpaces,
  type HttpResponseHead,
  type HttpTransportFailure,
  type OutboundHttpRequest,
  type UpstreamBaseRequest,
  type UpstreamOpMap,
  type UpstreamRequest,
  type UpstreamResponse,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

export type OllamaStandardOp =
  | 'openaiChatCompletions'
  | 'openaiResponses'
  | 'openaiResponsesCompact'
  | 'openaiCompletions'
  | 'openaiEmbeddings'
  | 'openaiAudioTranscriptions'
  | 'decision';

export type OllamaAnthropicOp =
  | 'anthropicMessages'
  | 'anthropicMessagesCountTokens';

const OUTBOUND_HTTP_PROVIDES = {
  'outbound.http.url': required,
  'outbound.http.method': required,
  'outbound.http.headers': required,
  'outbound.http.body': required,
} as const;

const parseOllamaConfigFromSnapshot = (upstream: UpstreamSnapshot): OllamaUpstreamConfig => {
  if (upstream.kind !== 'ollama') {
    throw new Error(`Expected ollama upstream record, got ${upstream.kind}`);
  }
  return parseOllamaUpstreamConfig(upstream.config);
};

const shouldArmOllamaProbes = (
  head: Result<HttpResponseHead, HttpTransportFailure>,
): boolean =>
  head.ok && ((head.value.status >= 200 && head.value.status < 300) || head.value.status === 429);

// Billable cloud inference arms a paired usage/balance refresh (1m debounce)
// and account identity probe (24h debounce + 60s in-memory failure cooldown)
// via detached work using the raw proxy-routed fetcher (never entering request
// HTTP dumps or TTFT timing) and fenced by `upstream.version`.
const armOllamaProbes = (
  upstream: UpstreamSnapshot,
  config: OllamaUpstreamConfig,
  scope: Pick<StageScope<UpstreamServices>, 'detach'>,
): void => {
  if (!isOllamaUsageEnabled(config) || upstream.id === '') return;
  scope.detach(async (services, log) => {
    const row = await services.repo.upstreams.getById(upstream.id);
    if (row === null || row.version !== upstream.version) return;
    const state = readOllamaUpstreamState(row.state);
    const now = Date.now();
    const fetcher = services.http.fetcher(upstream);
    const tasks: Promise<void>[] = [];

    if (isOllamaUsageProbeDue(state, now)) {
      tasks.push(
        refreshOllamaUsageProbe(upstream.id, config, fetcher, services.repo, upstream.version)
          .then(() => undefined)
          .catch((error: unknown) => {
            log.warn(`Failed to refresh Ollama usage for ${upstream.id}`, { error });
          }),
      );
    }
    if (isOllamaAccountProbeDue(state, now, upstream)) {
      tasks.push(
        refreshOllamaAccount(upstream.id, config, fetcher, services.repo, upstream.version)
          .then(() => undefined)
          .catch((error: unknown) => {
            log.warn(`Failed to refresh Ollama account for ${upstream.id}`, { error });
          }),
      );
    }
    if (tasks.length > 0) await Promise.all(tasks);
  });
};

export const createOllamaDispatchRequestStage = <Op extends OllamaStandardOp>(
  op: Op,
  build: (
    req: PickSpec<UpstreamBaseRequest & Pick<UpstreamOpMap[Op]['request'], 'payload'>, typeof UPSTREAM_CLOSED_REQUEST>,
    config: OllamaUpstreamConfig,
  ) => OutboundHttpRequest,
  billable = true,
): Step<UpstreamBaseRequest & Pick<UpstreamOpMap[Op]['request'], 'payload'>, UpstreamResponse<Op>, UpstreamServices> =>
  (upstreamOpSpaces[op] as unknown as Space<
    UpstreamBaseRequest & Pick<UpstreamOpMap[Op]['request'], 'payload'>,
    UpstreamResponse<Op>,
    UpstreamServices
  >).stage.step({
    name: `ollama:${UPSTREAM_OP_SLUG[op]}:dispatch-request`,
    request: {
      needs: UPSTREAM_CLOSED_REQUEST,
      provides: OUTBOUND_HTTP_PROVIDES,
    },
    response: {
      needs: { 'outbound.http.head': required },
    },
    execute: async (req, scope) => {
      const config = parseOllamaConfigFromSnapshot(req.upstream);
      const built = build(req, config);
      const res = await scope.next({
        ...req,
        'outbound.http.url': built.url,
        'outbound.http.method': built.method,
        'outbound.http.headers': built.headers,
        'outbound.http.body': built.body,
      });
      if (billable && shouldArmOllamaProbes(res['outbound.http.head'])) {
        armOllamaProbes(req.upstream, config, scope);
      }
      return res;
    },
  });

export const createOllamaAnthropicDispatchRequestStage = <Op extends OllamaAnthropicOp>(
  op: Op,
  build: (
    req: PickSpec<UpstreamRequest<'anthropicMessages'>, typeof UPSTREAM_ANTHROPIC_CLOSED_REQUEST>,
    config: OllamaUpstreamConfig,
  ) => OutboundHttpRequest,
  billable: boolean,
): Step<UpstreamRequest<'anthropicMessages'>, UpstreamResponse<Op>, UpstreamServices> =>
  (upstreamOpSpaces[op] as unknown as Space<
    UpstreamRequest<'anthropicMessages'>,
    UpstreamResponse<Op>,
    UpstreamServices
  >).stage.step({
    name: `ollama:${UPSTREAM_OP_SLUG[op]}:dispatch-request`,
    request: {
      needs: UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
      provides: OUTBOUND_HTTP_PROVIDES,
    },
    response: {
      needs: { 'outbound.http.head': required },
    },
    execute: async (req, scope) => {
      const config = parseOllamaConfigFromSnapshot(req.upstream);
      const built = build(req, config);
      const res = await scope.next({
        ...req,
        'outbound.http.url': built.url,
        'outbound.http.method': built.method,
        'outbound.http.headers': built.headers,
        'outbound.http.body': built.body,
      });
      if (billable && shouldArmOllamaProbes(res['outbound.http.head'])) {
        armOllamaProbes(req.upstream, config, scope);
      }
      return res;
    },
  });
