import type { OutboundHttpRequest } from '../../http/types.ts';
import type { UpstreamModel } from '../../model.ts';
import type { UpstreamSnapshot } from '../../record.ts';
import {
  UPSTREAM_OPS,
  type UpstreamOp,
  type UpstreamOpMap,
} from '../ops.ts';
import {
  upstreamOpSpace,
  type UpstreamOpBaseRequest,
  type UpstreamResponse,
  type UpstreamServices,
} from '../space.ts';
import {
  optional,
  required,
  type HttpHeaders,
  type Step,
} from '@floway-dev/pipeline';

export interface PrepareRequestInput<Op extends UpstreamOp> {
  readonly upstream: UpstreamSnapshot;
  readonly model: UpstreamModel;
  readonly payload: UpstreamOpMap[Op]['request']['payload'];
  readonly headers: HttpHeaders;
}

export interface PrepareRequestStageOptions<Op extends UpstreamOp> {
  readonly name?: string;
  readonly prepare: (input: PrepareRequestInput<Op>) => OutboundHttpRequest;
}

// Pure synchronous outbound HTTP request projection with one static port
// signature across all ops. Accepts only `(input) => OutboundHttpRequest` so
// async I/O, auth retries, validation short-circuits, probes, and response
// transforms compose as separate atomic stages.
export const createPrepareRequestStage = <Op extends UpstreamOp>(
  op: Op,
  options: PrepareRequestStageOptions<Op>,
): Step<UpstreamOpBaseRequest<Op>, UpstreamResponse<Op>, UpstreamServices> => {
  const space = upstreamOpSpace(op);
  const stageName = options.name ?? `upstream:${UPSTREAM_OPS[op].slug}:prepare-request`;

  return space.stage.step({
    name: stageName,
    request: {
      needs: {
        upstream: required,
        model: required,
        payload: required,
        'outbound.http.headers': optional,
      },
      provides: {
        'outbound.http.url': required,
        'outbound.http.method': required,
        'outbound.http.headers': required,
        'outbound.http.body': required,
      },
    },
    execute: async (req, scope) => {
      const prepared = options.prepare({
        upstream: req.upstream,
        model: req.model,
        payload: req.payload,
        headers: req['outbound.http.headers'] ?? [],
      });
      return await scope.next({
        ...req,
        'outbound.http.url': prepared.url,
        'outbound.http.method': prepared.method,
        'outbound.http.headers': prepared.headers,
        'outbound.http.body': prepared.body,
      });
    },
  });
};
