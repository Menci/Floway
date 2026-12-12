import type { UpstreamSnapshot } from '../../record.ts';
import type { ProtocolOperationResult } from '../space.ts';
import { defineStep, optional, required } from '@floway-dev/pipeline';
import { isJsonObject, type HttpRequestBody } from '@floway-dev/protocols/common';

export interface EmitOpenAIResponsesStoredRetentionOptions {
  readonly name: string;
  readonly resolveRetentionSeconds: (upstream: UpstreamSnapshot) => number;
}

// Mounted inside upstream `openaiResponses` pipelines after `build-http-request`
// so each upstream package remains the sole source of truth for per-response
// storage retention.
export const createEmitOpenAIResponsesStoredRetentionStage = (
  options: EmitOpenAIResponsesStoredRetentionOptions,
) =>
  defineStep({
    name: options.name,
    request: {
      needs: {
        upstream: required<UpstreamSnapshot>(),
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
      if (body.kind !== 'json' || !isJsonObject(body.value)) {
        throw new TypeError(`${options.name}: expected JSON object outbound.http.body, got ${body.kind}`);
      }
      if (body.value.store === false) {
        return res;
      }
      const retentionSeconds = options.resolveRetentionSeconds(req.upstream);
      if (retentionSeconds === 0) {
        return res;
      }
      return {
        ...res,
        'openaiResponses.storedRetentionSeconds': retentionSeconds,
      };
    },
  });
