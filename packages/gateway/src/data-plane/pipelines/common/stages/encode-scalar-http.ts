import { filterResponseHeaders, renderUpstreamErrorResponse } from '../errors.ts';
import { jsonResponseHeaders, wrapNonJsonApiError } from '../http-encode.ts';
import {
  gatewayHttpSpace,
  type GatewayHttpEdgeRequest,
  type GatewayHttpEdgeResponse,
  type GatewayServices,
} from '../space.ts';
import { isStream, required, type Step } from '@floway-dev/pipeline';
import {
  UPSTREAM_OP_SLUG,
  type DownstreamHttpResponseBody,
  type UpstreamOp,
} from '@floway-dev/upstream';

export interface EncodeScalarHttpStageOptions {
  readonly name?: string;
  readonly bodyEncoding: 'json' | 'buffered';
  readonly wrapNonJson?: (text: string, status: number) => Record<string, unknown>;
}

export const createEncodeScalarHttpStage = <Op extends UpstreamOp>(
  op: Op,
  options: EncodeScalarHttpStageOptions,
): Step<GatewayHttpEdgeRequest<Op>, GatewayHttpEdgeResponse<Op>, GatewayServices> => {
  const space = gatewayHttpSpace(op);
  const stageName = options.name ?? `gateway:${UPSTREAM_OP_SLUG[op]}:encode-scalar-http`;
  const wrapNonJson = options.wrapNonJson ?? wrapNonJsonApiError;

  return space.stage.step({
    name: stageName,
    response: {
      needs: {
        'upstream.head': required,
        response: required,
      },
      consumes: ['upstream.head', 'response'],
      provides: {
        'http.head': required,
        'http.body': required,
      },
    },
    execute: async (req, scope) => {
      const res = await scope.next(req);
      const { 'upstream.head': upstreamHead, response, ...rest } = res;

      if (!response.ok) {
        const rendered = renderUpstreamErrorResponse(response.error, {
          head: upstreamHead,
          wrapNonJson,
        });
        return {
          ...rest,
          'http.head': rendered.head,
          'http.body': rendered.body,
        };
      }

      if (isStream(response.value)) {
        throw new Error(`${stageName}: expected scalar response`);
      }

      if (options.bodyEncoding === 'buffered') {
        const body = response.value as Exclude<DownstreamHttpResponseBody, { readonly kind: 'sse' }>;
        return {
          ...rest,
          'http.head': {
            status: upstreamHead?.status ?? 200,
            headers: body.kind === 'json'
              ? jsonResponseHeaders(upstreamHead)
              : filterResponseHeaders(upstreamHead?.headers ?? []),
          },
          'http.body': body,
        };
      }

      return {
        ...rest,
        'http.head': {
          status: upstreamHead?.status ?? 200,
          headers: jsonResponseHeaders(upstreamHead),
        },
        'http.body': { kind: 'json', value: response.value },
      };
    },
  });
};
