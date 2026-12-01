import { gatewayFactsFor, type SelectedCandidate } from '../facts.ts';
import {
  allowsBody,
  encodedHttpResponse,
  errorHttpResponse,
  jsonHttpResponse,
  localHttpHead,
} from '../lib/errors.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import type {
  ProtocolError,
  UpstreamOperation,
  UpstreamOutcome,
  UpstreamResult,
} from '@floway-dev/upstream';

export interface EncodeJsonOptions<Op extends UpstreamOperation> {
  readonly name?: string;
  readonly encodeResult?: (
    result: UpstreamResult<Op>,
    http: HttpResponseFact,
  ) => HttpResponseFact;
  readonly encodeError?: (
    error: ProtocolError,
    http: HttpResponseFact | null,
    aborted: boolean,
  ) => HttpResponseFact;
}

const enforceNullBodyStatus = (response: HttpResponseFact): HttpResponseFact =>
  allowsBody(response.status) || response.body === null
    ? response
    : { ...response, body: null };

export const createEncodeJsonStage = <Op extends UpstreamOperation>(
  options?: EncodeJsonOptions<Op>,
) => {
  const { defineStage } = gatewayFactsFor<Op>();
  return defineStage({
    name: options?.name ?? 'encode-json',
    through: {
      request: { needs: {}, provides: {}, consumes: [] },
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<Op>>(),
          candidate: optional<SelectedCandidate>(),
        },
        provides: {
          http: required<HttpResponseFact | null>(),
        },
        consumes: ['outcome'],
      },
    },
    async execute(facts, scope) {
      const { http, outcome, ...rest } = await scope.next(facts);

      if (outcome.kind === 'error') {
        if (scope.signal.aborted) {
          scope.services.dump?.failed(scope.signal.reason);
        } else {
          scope.services.dump?.error(
            outcome.source === 'upstream' ? 'upstream' : 'gateway',
            rest.candidate?.upstream.id,
          );
        }
        const encoded = options?.encodeError !== undefined
          ? options.encodeError(outcome, http, scope.signal.aborted)
          : errorHttpResponse(http, outcome, scope.signal.aborted);
        return { ...rest, http: enforceNullBodyStatus(encoded) };
      }

      if (outcome.kind === 'result') {
        const head = http ?? localHttpHead(200);
        if (options?.encodeResult !== undefined) {
          return { ...rest, http: enforceNullBodyStatus(options.encodeResult(outcome.result, head)) };
        }
        const encoded = outcome.result === null
          ? encodedHttpResponse(head, null)
          : outcome.result instanceof Uint8Array
            ? encodedHttpResponse(head, allowsBody(head.status) ? outcome.result : null)
            : jsonHttpResponse(head, outcome.result);
        return { ...rest, http: enforceNullBodyStatus(encoded) };
      }

      throw new TypeError('JSON encoder received a stream outcome');
    },
  });
};
