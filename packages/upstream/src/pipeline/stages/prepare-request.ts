import type { OutboundHttpRequest } from '../../http/types.ts';
import type { UpstreamModel } from '../../model.ts';
import type { UpstreamSnapshot } from '../../record.ts';
import {
  UPSTREAM_OPS,
  type UpstreamOp,
  type UpstreamOpMap,
} from '../ops.ts';
import {
  defineStep,
  optional,
  required,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import type { HttpRequestBody } from '@floway-dev/protocols/common';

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
) => {
  const stageName = options.name ?? `upstream:${UPSTREAM_OPS[op].slug}:prepare-request`;

  return defineStep({
    name: stageName,
    request: {
      needs: {
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModel>(),
        payload: required<UpstreamOpMap[Op]['request']['payload']>(),
        'outbound.http.headers': optional<HttpHeaders>(),
      },
      provides: {
        'outbound.http.url': required<string>(),
        'outbound.http.method': required<string>(),
        'outbound.http.headers': required<HttpHeaders>(),
        'outbound.http.body': required<HttpRequestBody>(),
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
