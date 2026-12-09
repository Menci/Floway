import { isOllamaAccountProbeDue, refreshOllamaAccount } from '../../account-probe.ts';
import { parseOllamaUpstreamConfig, type OllamaUpstreamConfig } from '../../config.ts';
import { readOllamaUpstreamState } from '../../state.ts';
import { isOllamaUsageEnabled, isOllamaUsageProbeDue, refreshOllamaUsageProbe } from '../../usage-probe.ts';
import {
  defineSpace,
  required,
  type HttpHeaders,
  type PickSpec,
  type Result,
  type StageScope,
  type Step,
} from '@floway-dev/pipeline';
import type { HttpRequestBody } from '@floway-dev/protocols/common';
import {
  responseHeadOf,
  UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
  UPSTREAM_CLOSED_REQUEST,
  UPSTREAM_OP_SLUG,
  type UpstreamBaseRequest,
  type UpstreamError,
  type UpstreamOk,
  type UpstreamOpBaseRequest,
  type UpstreamRequestPayload,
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

export type OllamaOp = OllamaStandardOp | OllamaAnthropicOp;

export type OllamaAnthropicRequest<Op extends OllamaAnthropicOp> =
  UpstreamOpBaseRequest<Op> & { anthropicBeta: readonly string[] };

export interface PreparedOllamaHttpRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: HttpHeaders;
  readonly body: HttpRequestBody;
}

interface OllamaDispatchStepRequest<Op extends OllamaOp> extends UpstreamBaseRequest {
  payload: UpstreamRequestPayload<Op>;
  anthropicBeta?: readonly string[];
}

const parseOllamaConfigFromSnapshot = (upstream: UpstreamSnapshot): OllamaUpstreamConfig => {
  if (upstream.kind !== 'ollama') {
    throw new Error(`Expected ollama upstream record, got ${upstream.kind}`);
  }
  return parseOllamaUpstreamConfig(upstream.config);
};

const isStringArray = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every(entry => typeof entry === 'string');

const readAnthropicBeta = (req: object): readonly string[] => {
  if ('anthropicBeta' in req && isStringArray(req.anthropicBeta)) {
    return req.anthropicBeta;
  }
  throw new Error('Expected anthropicBeta on Ollama Anthropic request');
};

const shouldArmOllamaProbes = (
  result: Result<UpstreamOk<unknown>, UpstreamError>,
): boolean => {
  if (!result.ok && result.error.kind === 'transport') return false;
  const head = responseHeadOf(result);
  return head !== null && ((head.status >= 200 && head.status < 300) || head.status === 429);
};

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

const buildDispatchRequestStage = <Op extends OllamaOp>(
  op: Op,
  needs: typeof UPSTREAM_CLOSED_REQUEST | typeof UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
  build: (
    req: PickSpec<UpstreamOpBaseRequest<Op>, typeof UPSTREAM_CLOSED_REQUEST>,
    config: OllamaUpstreamConfig,
  ) => PreparedOllamaHttpRequest,
  billable: boolean,
): Step<OllamaDispatchStepRequest<Op>, UpstreamResponse<Op>, UpstreamServices> =>
  defineSpace<OllamaDispatchStepRequest<Op>, UpstreamResponse<Op>, UpstreamServices>().stage.step({
    name: `ollama:${UPSTREAM_OP_SLUG[op]}:dispatch-request`,
    request: {
      needs,
      provides: {
        'http.url': required,
        'http.method': required,
        'http.headers': required,
        'http.body': required,
      },
    },
    response: {
      needs: { response: required },
    },
    execute: async (req, scope) => {
      const config = parseOllamaConfigFromSnapshot(req.upstream);
      const built = build(req, config);
      const res = await scope.next({
        ...req,
        'http.url': built.url,
        'http.method': built.method,
        'http.headers': built.headers,
        'http.body': built.body,
      });
      if (billable && shouldArmOllamaProbes(res.response)) {
        armOllamaProbes(req.upstream, config, scope);
      }
      return res;
    },
  });

export const createOllamaDispatchRequestStage = <Op extends OllamaStandardOp>(
  op: Op,
  build: (
    req: PickSpec<UpstreamOpBaseRequest<Op>, typeof UPSTREAM_CLOSED_REQUEST>,
    config: OllamaUpstreamConfig,
  ) => PreparedOllamaHttpRequest,
  billable = true,
): Step<UpstreamOpBaseRequest<Op>, UpstreamResponse<Op>, UpstreamServices> =>
  buildDispatchRequestStage(op, UPSTREAM_CLOSED_REQUEST, build, billable);

export const createOllamaAnthropicDispatchRequestStage = <Op extends OllamaAnthropicOp>(
  op: Op,
  build: (
    req: PickSpec<OllamaAnthropicRequest<Op>, typeof UPSTREAM_ANTHROPIC_CLOSED_REQUEST>,
    config: OllamaUpstreamConfig,
  ) => PreparedOllamaHttpRequest,
  billable: boolean,
): Step<OllamaAnthropicRequest<Op>, UpstreamResponse<Op>, UpstreamServices> =>
  buildDispatchRequestStage(
    op,
    UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
    (req, config) => build({ ...req, anthropicBeta: readAnthropicBeta(req) }, config),
    billable,
  );
