import type { CustomAuthStyle, CustomPathOverrideKey } from '../../../config.ts';
import { pathOverrideFor } from '../../../endpoints.ts';
import { customConfig } from '../lib/config.ts';
import { applyAuthAndContentType } from '../lib/headers.ts';
import { encodeJsonBody, parseCustomResult, parseCustomStream, type ResultDecoder } from '../lib/http.ts';
import type { HttpHeaders, HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import { optional, required, transform } from '@floway-dev/pipeline';
import {
  joinBaseAndPath,
  upstreamFactsFor,
  type ProtocolError,
  type ProtocolResult,
  type ProtocolStream,
  type ProtocolStreamDecoder,
  type UpstreamEvent,
  type UpstreamModelSnapshot,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamResult,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

type HybridJsonOperation = 'openaiCompletions' | 'openaiImagesGenerations';

export interface DialJsonHybridOptions<Op extends HybridJsonOperation> {
  readonly operation: Op;
  readonly pathKey: CustomPathOverrideKey;
  readonly auth: CustomAuthStyle;
  readonly wantsStream: (payload: UpstreamPayload<Op>) => boolean;
  readonly decodeStream: ProtocolStreamDecoder<UpstreamEvent<Op>>;
  readonly decodeResult: ResultDecoder<UpstreamResult<Op>>;
  readonly maxResultBodyBytes: number;
  readonly toOutcome: (
    outcome: ProtocolStream<UpstreamEvent<Op>> | ProtocolResult<UpstreamResult<Op>> | ProtocolError,
  ) => UpstreamOutcome<Op>;
}

export const createDialJsonHybridStage = <Op extends HybridJsonOperation>(options: DialJsonHybridOptions<Op>) => {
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
    execute: transform(scope => {
      let wantsStream = false;
      return {
        request: facts => {
          const { payload, ...rest } = facts;
          const config = customConfig(rest.upstream);
          wantsStream = options.wantsStream(payload);
          return {
            ...rest,
            'http.url': joinBaseAndPath(config.baseUrl, pathOverrideFor(config, options.pathKey)),
            'http.method': 'POST',
            'http.headers': applyAuthAndContentType(rest['http.headers'], config, options.auth, 'application/json'),
            'http.body': encodeJsonBody({ ...payload, model: rest.model.upstreamModelId }),
          };
        },
        response: async back => {
          const { 'http.error': failure, ...answer } = back;
          const parsed = wantsStream
            ? await parseCustomStream(answer.http, failure, scope, options.decodeStream, options.auth)
            : await parseCustomResult(
                answer.http,
                failure,
                scope,
                options.decodeResult,
                options.maxResultBodyBytes,
                options.auth,
              );
          return { ...answer, http: parsed.http, outcome: options.toOutcome(parsed.outcome) };
        },
      };
    }),
  });
};
