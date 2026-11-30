import { customConfig } from '../../../common/lib/config.ts';
import { applyAuthAndContentType } from '../../../common/lib/headers.ts';
import {
  TEXT_RESULT_BODY_BYTES,
  encodeJsonBody,
  keepBytes,
  parseCustomResult,
} from '../../../common/lib/http.ts';
import type { HttpHeaders, HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import { optional, required, transform } from '@floway-dev/pipeline';
import { DEFAULT_RERANK_PATHS, serializeRerankRequest } from '@floway-dev/protocols/rerank';
import {
  joinBaseAndPath,
  upstreamFactsFor,
  type UpstreamModelSnapshot,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const { defineStage } = upstreamFactsFor<'rerank'>();

export const rerankDial = defineStage({
  name: 'custom.rerank.dial',
  through: {
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<UpstreamPayload<'rerank'>>(),
      },
      provides: {
        'http.url': required<string>(),
        'http.method': required<string>(),
        'http.headers': required<HttpHeaders>(),
        'http.body': required<Uint8Array | null>(),
      },
      consumes: ['payload'],
    },
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
        'http.error': optional<HttpStreamError>(),
      },
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'rerank'>>(),
      },
      consumes: ['http.error'],
    },
  },
  execute: transform(scope => ({
    request: facts => {
      const { payload, ...rest } = facts;
      const target = rest.model.rerankTarget;
      if (target === undefined) throw new Error(`Rerank model ${rest.model.id} has no outbound target`);
      const config = customConfig(rest.upstream);
      const path = target.path ?? DEFAULT_RERANK_PATHS[target.protocol];
      const body = serializeRerankRequest(target.protocol, rest.model.upstreamModelId, payload);
      return {
        ...rest,
        'http.url': joinBaseAndPath(config.baseUrl, path),
        'http.method': 'POST',
        'http.headers': applyAuthAndContentType(rest['http.headers'], config, 'bearer', 'application/json'),
        'http.body': encodeJsonBody(body),
      };
    },
    response: async back => {
      const { 'http.error': failure, ...answer } = back;
      const parsed = await parseCustomResult(answer.http, failure, scope, keepBytes, TEXT_RESULT_BODY_BYTES, 'bearer');
      return { ...answer, http: parsed.http, outcome: parsed.outcome };
    },
  })),
});
