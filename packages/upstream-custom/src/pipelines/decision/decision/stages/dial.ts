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
import { DEFAULT_DECISION_PATHS, serializeDecisionRequest } from '@floway-dev/protocols/decision';
import {
  joinBaseAndPath,
  upstreamFactsFor,
  type UpstreamModelSnapshot,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const { defineStage } = upstreamFactsFor<'decision'>();

export const decisionDial = defineStage({
  name: 'custom.decision.dial',
  through: {
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<UpstreamPayload<'decision'>>(),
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
        outcome: required<UpstreamOutcome<'decision'>>(),
      },
      consumes: ['http.error'],
    },
  },
  execute: transform(scope => ({
    request: facts => {
      const { payload, ...rest } = facts;
      const target = rest.model.decisionTarget;
      if (target === undefined) throw new Error(`Decision model ${rest.model.id} has no outbound target`);
      const config = customConfig(rest.upstream);
      const path = target.path ?? DEFAULT_DECISION_PATHS[target.protocol];
      const body = serializeDecisionRequest(target.protocol, rest.model.upstreamModelId, payload);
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
