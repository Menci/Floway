import { rawModelFor } from '../../../models.ts';
import { dispatchCopilotHttp } from '../lib/dispatch.ts';
import { defineSpace, optional, required } from '@floway-dev/pipeline';
import type { HttpRequestBody } from '@floway-dev/protocols/common';
import {
  UPSTREAM_CLOSED_REQUEST,
  UPSTREAM_OP_SLUG,
  type UpstreamModel,
  type UpstreamOpBaseRequest,
  type UpstreamRequestPayload,
  type UpstreamResponse,
  type UpstreamServices,
} from '@floway-dev/upstream';

export type CopilotStandardOp =
  | 'openaiEmbeddings'
  | 'openaiImagesGenerations'
  | 'openaiImagesEdits'
  | 'decision';

export type CopilotStandardRequestBuilder<Op extends CopilotStandardOp> = (args: {
  readonly model: UpstreamModel;
  readonly payload: UpstreamRequestPayload<Op>;
  readonly rawModelId: string;
}) => { readonly path: string; readonly body: HttpRequestBody };

export const createCopilotStandardDispatchRequestStage = <Op extends CopilotStandardOp>(
  op: Op,
  buildRequest: CopilotStandardRequestBuilder<Op>,
) => {
  const space = defineSpace<UpstreamOpBaseRequest<Op>, UpstreamResponse<Op>, UpstreamServices>();

  return space.stage.step({
    name: `copilot:${UPSTREAM_OP_SLUG[op]}:dispatch-request`,
    request: {
      needs: UPSTREAM_CLOSED_REQUEST,
      provides: {
        'outbound.http.url': required,
        'outbound.http.method': required,
        'outbound.http.headers': required,
        'outbound.http.body': required,
      },
    },
    response: {
      needs: {
        'outbound.http.head': required,
      },
      provides: {
        model: optional,
      },
    },
    shortCircuit: {
      'outbound.http.head': required,
      'outbound.http.dialStartedAt': optional,
      response: required,
    },
    execute: async (req, scope) => {
      const rawModel = rawModelFor(req.model, op);
      const { path, body } = buildRequest({
        model: req.model,
        payload: req.payload,
        rawModelId: rawModel.id,
      });

      return await dispatchCopilotHttp({
        req,
        path,
        body,
        wireModelId: rawModel.id,
        next: scope.next,
        scope,
      });
    },
  });
};
