import { filterResponseHeaders, renderOperationErrorResponse } from '../lib/errors.ts';
import { jsonResponseHeaders, wrapNonJsonApiError } from '../lib/http-encode.ts';
import type {
  GatewayHttpEdgeResponse,
  GatewayHttpOpBaseRequest,
  GatewayServices,
} from '../space.ts';
import { defineSpace, isStream, required, type Step } from '@floway-dev/pipeline';
import type { BufferedHttpBody } from '@floway-dev/protocols/common';
import {
  UPSTREAM_OP_SLUG,
  type UpstreamOp,
} from '@floway-dev/upstream';

export interface EncodeScalarHttpStageOptions {
  readonly name?: string;
  readonly bodyEncoding: 'json' | 'buffered';
  readonly wrapNonJson?: (text: string, status: number) => unknown;
}

export const createEncodeScalarHttpStage = <Op extends UpstreamOp>(
  op: Op,
  options: EncodeScalarHttpStageOptions,
): Step<GatewayHttpOpBaseRequest<Op>, GatewayHttpEdgeResponse<Op>, GatewayServices> => {
  const space = defineSpace<
    GatewayHttpOpBaseRequest<Op>,
    GatewayHttpEdgeResponse<Op>,
    GatewayServices
  >();
  const stageName = options.name ?? `gateway:${UPSTREAM_OP_SLUG[op]}:encode-scalar-http`;
  const wrapNonJson = options.wrapNonJson ?? wrapNonJsonApiError;

  return space.stage.step({
    name: stageName,
    response: {
      needs: {
        response: required,
        'outbound.http.head': required,
      },
      consumes: ['response', 'outbound.http.head'],
      provides: {
        'inbound.http.head': required,
        'inbound.http.body': required,
      },
    },
    execute: async (req, scope) => {
      const res = await scope.next(req);
      const { response, 'outbound.http.head': headResult, ...rest } = res;

      if (!response.ok) {
        const rendered = renderOperationErrorResponse(headResult, response.error, { wrapNonJson });
        return {
          ...rest,
          'inbound.http.head': rendered.head,
          'inbound.http.body': rendered.body,
        };
      }

      if (!headResult.ok) {
        throw new Error(`${stageName}: successful response arrived without outbound.http.head`);
      }

      const upstreamHead = headResult.value;
      const value = response.value;
      if (isStream(value)) {
        throw new Error(`${stageName}: expected scalar response`);
      }

      if (options.bodyEncoding === 'buffered') {
        const body = value as BufferedHttpBody;
        return {
          ...rest,
          'inbound.http.head': {
            status: upstreamHead.status,
            headers: body.kind === 'json'
              ? jsonResponseHeaders(upstreamHead)
              : filterResponseHeaders(upstreamHead.headers),
          },
          'inbound.http.body': body,
        };
      }

      return {
        ...rest,
        'inbound.http.head': {
          status: upstreamHead.status,
          headers: jsonResponseHeaders(upstreamHead),
        },
        'inbound.http.body': { kind: 'json', value },
      };
    },
  });
};
