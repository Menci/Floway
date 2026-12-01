import { pathOverrideFor } from '../../../../endpoints.ts';
import { customConfig } from '../../../common/lib/config.ts';
import { applyAuthAndContentType } from '../../../common/lib/headers.ts';
import { encodeJsonBody, parseCustomStream } from '../../../common/lib/http.ts';
import { openaiChatCompletionsSpace } from '../lib/facts.ts';
import type { HttpHeaders, HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import { optional, required, transform } from '@floway-dev/pipeline';
import type { JsonObject } from '@floway-dev/protocols/common';
import { decodeOpenAIChatCompletionsStream } from '@floway-dev/protocols/openai-chat-completions';
import {
  joinBaseAndPath,
  type UpstreamModelSnapshot,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const { defineStage } = openaiChatCompletionsSpace;

export const openaiChatCompletionsDial = defineStage({
  name: 'custom.openaiChatCompletions.dial',
  through: {
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<UpstreamPayload<'openaiChatCompletions'>>(),
        wirePayload: optional<JsonObject>(),
      },
      provides: {
        'http.url': required<string>(),
        'http.method': required<string>(),
        'http.headers': required<HttpHeaders>(),
        'http.body': required<Uint8Array | null>(),
      },
      consumes: ['payload', 'wirePayload'],
    },
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
        'http.error': optional<HttpStreamError>(),
      },
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
      },
      consumes: ['http.error'],
    },
  },
  execute: transform(scope => ({
    request: facts => {
      const { payload, wirePayload, ...rest } = facts;
      const config = customConfig(rest.upstream);
      const wire = wirePayload ?? payload;
      return {
        ...rest,
        'http.url': joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/chat/completions')),
        'http.method': 'POST',
        'http.headers': applyAuthAndContentType(rest['http.headers'], config, 'bearer', 'application/json'),
        'http.body': encodeJsonBody({ ...wire, model: rest.model.upstreamModelId, stream: true }),
      };
    },
    response: async back => {
      const { 'http.error': failure, ...answer } = back;
      const parsed = await parseCustomStream(answer.http, failure, scope, decodeOpenAIChatCompletionsStream, 'bearer');
      return { ...answer, http: parsed.http, outcome: parsed.outcome };
    },
  })),
});
