import { prepareClaudeCodeWireRequest } from '../lib/shaping.ts';
import type { HttpHeaders } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import {
  upstreamOperationFacts,
  type AnthropicMessagesRequestPayload,
  type UpstreamModel,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

export const shapeRequestStage = upstreamOperationFacts<'anthropicMessages'>().defineStage({
  name: 'claude-code:shape-request',
  through: {
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModel>(),
        payload: required<AnthropicMessagesRequestPayload>(),
      },
      provides: {
        'http.url': required<string>(),
        'http.method': required<string>(),
        'http.headers': required<HttpHeaders>(),
        'http.body': required<Uint8Array | null>(),
      },
      consumes: ['payload'],
    },
  },
  execute: async (facts, scope) => {
    const prepared = prepareClaudeCodeWireRequest({
      headers: facts['http.headers'],
      payload: facts.payload,
      model: facts.model,
      upstreamId: facts.upstream.id,
    });
    const { payload: _consumedPayload, ...rest } = facts;
    return await scope.next({
      ...rest,
      'http.url': prepared.url,
      'http.method': prepared.method,
      'http.headers': prepared.headers,
      'http.body': prepared.body,
    });
  },
});
