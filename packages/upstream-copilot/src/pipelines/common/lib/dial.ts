import { acquireCopilotToken, attachCopilotAuthHeaders } from '../../../auth.ts';
import { assertCopilotUpstreamSnapshot } from '../../../config.ts';
import { parseCopilotQuotaHeaders, putCopilotQuota, type CopilotQuotaSnapshot } from '../../../quota.ts';
import type { HttpHeaders, HttpResponseFact, HttpTransportResult } from '@floway-dev/http';
import type { ProducerScope } from '@floway-dev/pipeline';
import {
  defaultParseResponseConfig,
  parseResponse,
  type ParseResponseConfig,
  type UpstreamModel,
  type UpstreamOperation,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

export interface PreparedCopilotRequest<Op extends UpstreamOperation> {
  readonly path: string;
  readonly method?: string;
  readonly headers: HttpHeaders;
  readonly body: Uint8Array | null;
  readonly contentType?: string;
  readonly usageModelKey?: string;
  readonly parse?: ParseResponseConfig<Op>;
}

// Every Copilot data-plane response carries the seat's entitlement in
// `x-quota-snapshot-*` ahead of the response body (streaming included).
// Malformed headers are logged and ignored so they never fail the live
// response; valid snapshots persist via `scope.detach` with no catch-warn
// double logging so background persistence failures route directly to waitUntil.
const scheduleQuotaCapture = (
  upstreamId: string,
  http: HttpResponseFact | null,
  scope: Pick<ProducerScope<UpstreamServices>, 'detach' | 'log'>,
): void => {
  if (http === null) return;
  let snapshot: CopilotQuotaSnapshot | null;
  try {
    snapshot = parseCopilotQuotaHeaders(http.headers, new Date());
  } catch (error) {
    scope.log.warn(`Failed to parse Copilot quota snapshot for ${upstreamId}:`, error);
    return;
  }
  if (snapshot === null) return;
  const observed = snapshot;
  scope.detach(async workerScope => {
    await putCopilotQuota(upstreamId, observed, workerScope.services.repo);
  });
};

export const finishCopilotDial = async <Op extends UpstreamOperation, TRest extends object>(
  op: Op,
  upstream: UpstreamSnapshot,
  model: UpstreamModel,
  payload: UpstreamPayload<Op>,
  prepared: PreparedCopilotRequest<Op>,
  dispatch: (request: {
    readonly 'http.url': string;
    readonly 'http.method': string;
    readonly 'http.headers': HttpHeaders;
    readonly 'http.body': Uint8Array | null;
  }) => Promise<TRest & { readonly 'http.result': HttpTransportResult }>,
  scope: ProducerScope<UpstreamServices>,
): Promise<
  | { readonly http: null; readonly outcome: UpstreamOutcome<Op> }
  | (TRest & { readonly http: HttpResponseFact | null; readonly outcome: UpstreamOutcome<Op>; readonly usageModelKey?: string })
> => {
  const copilot = assertCopilotUpstreamSnapshot(upstream);
  const tokenResult = await acquireCopilotToken(
    {
      id: copilot.id,
      githubHost: copilot.config.githubHost,
      githubToken: copilot.config.githubToken,
    },
    () => scope.services.fetcher(upstream, { purpose: 'auxiliary' }),
    scope.services.repo,
    {
      signal: scope.signal,
      log: scope.log,
      schedulePersist: work => {
        scope.detach(workerScope => work(workerScope.services.repo));
      },
    },
  );
  if (!tokenResult.ok) {
    return {
      http: null,
      outcome: { kind: 'error', error: tokenResult.error },
    };
  }

  const headers = attachCopilotAuthHeaders(
    prepared.headers,
    tokenResult.value.token,
    prepared.contentType,
  );
  const back = await dispatch({
    'http.url': `${tokenResult.value.baseUrl}${prepared.path}`,
    'http.method': prepared.method ?? 'POST',
    'http.headers': headers,
    'http.body': prepared.body,
  });

  const { 'http.result': httpResult, ...rest } = back;
  const parseConfig = prepared.parse ?? defaultParseResponseConfig(op, payload);
  const parsed = await parseResponse<Op>(httpResult, scope, parseConfig);
  scheduleQuotaCapture(copilot.id, parsed.http, scope);

  const usageModelKey = parsed.outcome.kind !== 'error'
    && prepared.usageModelKey !== undefined
    && prepared.usageModelKey !== model.upstreamModelId
    ? prepared.usageModelKey
    : undefined;

  return {
    ...(rest as TRest),
    http: parsed.http,
    outcome: parsed.outcome,
    ...(usageModelKey === undefined ? {} : { usageModelKey }),
  };
};
