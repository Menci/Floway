import { filterResponseHeaders, renderUpstreamErrorResponse } from '../lib/errors.ts';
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
  readonly wrapNonJson?: (text: string, status: number) => Record<string, unknown>;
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
      },
      consumes: ['response'],
      provides: {
        'http.head': required,
        'http.body': required,
      },
    },
    execute: async (req, scope) => {
      const res = await scope.next(req);
      const { response, ...rest } = res;

      if (!response.ok) {
        const rendered = renderUpstreamErrorResponse(response.error, { wrapNonJson });
        return {
          ...rest,
          'http.head': rendered.head,
          'http.body': rendered.body,
        };
      }

      const { head: upstreamHead, value } = response.value;
      if (isStream(value)) {
        throw new Error(`${stageName}: expected scalar response`);
      }

      if (options.bodyEncoding === 'buffered') {
        const body = value as BufferedHttpBody;
        return {
          ...rest,
          'http.head': {
            status: upstreamHead.status,
            headers: body.kind === 'json'
              ? jsonResponseHeaders(upstreamHead)
              : filterResponseHeaders(upstreamHead.headers),
          },
          'http.body': body,
        };
      }

      return {
        ...rest,
        'http.head': {
          status: upstreamHead.status,
          headers: jsonResponseHeaders(upstreamHead),
        },
        'http.body': { kind: 'json', value },
      };
    },
  });
};
