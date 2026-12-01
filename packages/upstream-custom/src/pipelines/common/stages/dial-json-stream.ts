import type { CustomAuthStyle, CustomPathOverrideKey } from '../../../config.ts';
import { pathOverrideFor } from '../../../endpoints.ts';
import { customConfig } from '../lib/config.ts';
import { applyAuthAndContentType } from '../lib/headers.ts';
import { encodeJsonBody, parseCustomStream } from '../lib/http.ts';
import type { HttpHeaders, HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import { optional, required, transform } from '@floway-dev/pipeline';
import {
  joinBaseAndPath,
  upstreamFactsFor,
  type ProtocolError,
  type ProtocolStream,
  type ProtocolStreamDecoder,
  type UpstreamEvent,
  type UpstreamModelSnapshot,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

type StreamOnlyOperation = 'anthropicMessages' | 'openaiResponses';

export interface DialJsonStreamOptions<Op extends StreamOnlyOperation> {
  readonly operation: Op;
  readonly pathKey: CustomPathOverrideKey;
  readonly auth: CustomAuthStyle;
  readonly decodeStream: ProtocolStreamDecoder<UpstreamEvent<Op>>;
  readonly toOutcome: (outcome: ProtocolStream<UpstreamEvent<Op>> | ProtocolError) => UpstreamOutcome<Op>;
}

export const createDialJsonStreamStage = <Op extends StreamOnlyOperation>(options: DialJsonStreamOptions<Op>) => {
  const { defineStage } = upstreamFactsFor<Op>();
  return defineStage({
    name: `custom.${options.operation}.dial`,
    through: {
      request: {
        needs: {
          'http.headers': required<HttpHeaders>(),
          upstream: required<UpstreamSnapshot>(),
          model: required<UpstreamModelSnapshot>(),
          payload: required<UpstreamPayload<Op>>(),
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
          outcome: required<UpstreamOutcome<Op>>(),
        },
        consumes: ['http.error'],
      },
    },
    execute: transform(scope => ({
      request: facts => {
        const { payload, ...rest } = facts;
        const config = customConfig(rest.upstream);
        return {
          ...rest,
          'http.url': joinBaseAndPath(config.baseUrl, pathOverrideFor(config, options.pathKey)),
          'http.method': 'POST',
          'http.headers': applyAuthAndContentType(rest['http.headers'], config, options.auth, 'application/json'),
          'http.body': encodeJsonBody({ ...payload, model: rest.model.upstreamModelId, stream: true }),
        };
      },
      response: async back => {
        const { 'http.error': failure, ...answer } = back;
        const parsed = await parseCustomStream(answer.http, failure, scope, options.decodeStream, options.auth);
        return { ...answer, http: parsed.http, outcome: options.toOutcome(parsed.outcome) };
      },
    })),
  });
};
