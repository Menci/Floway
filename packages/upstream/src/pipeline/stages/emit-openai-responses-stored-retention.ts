import type { UpstreamModel } from '../../model.ts';
import type { UpstreamSnapshot } from '../../record.ts';
import { PROTOCOL_OPS } from '../ops.ts';
import type { ProtocolOperationResult } from '../space.ts';
import { defineStep, optional, required } from '@floway-dev/pipeline';
import { isJsonObject, type HttpRequestBody } from '@floway-dev/protocols/common';

export interface EmitOpenAIResponsesStoredRetentionOptions {
  readonly name?: string;
  readonly resolveRetentionSeconds: (req: {
    readonly upstream: UpstreamSnapshot;
    readonly model: UpstreamModel;
  }) => number | undefined;
}

// Emits `openaiResponses.storedRetentionSeconds` on successful responses whose
// final outbound JSON body did not disable storage (`store === false`).
// Mounted inside upstream `openaiResponses` pipelines after `build-http-request`
// so each upstream package remains the sole source of truth for per-response
// storage retention.
export const createEmitOpenAIResponsesStoredRetentionStage = (
  options: EmitOpenAIResponsesStoredRetentionOptions,
) =>
  defineStep({
    name: options.name ?? `upstream:${PROTOCOL_OPS.openaiResponses.slug}:emit-stored-retention`,
    request: {
      needs: {
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModel>(),
        'outbound.http.body': required<HttpRequestBody>(),
      },
    },
    response: {
      needs: {
        response: required<ProtocolOperationResult<'openaiResponses'>>(),
      },
      provides: {
        'openaiResponses.storedRetentionSeconds': optional<number>(),
      },
    },
    execute: async (req, scope) => {
      const res = await scope.next(req);
      if (!res.response.ok) return res;
      const body = req['outbound.http.body'];
      if (body.kind !== 'json' || !isJsonObject(body.value) || body.value.store === false) {
        return res;
      }
      const retentionSeconds = options.resolveRetentionSeconds({
        upstream: req.upstream,
        model: req.model,
      });
      if (retentionSeconds === undefined || retentionSeconds <= 0) {
        return res;
      }
      return {
        ...res,
        'openaiResponses.storedRetentionSeconds': retentionSeconds,
      };
    },
  });
