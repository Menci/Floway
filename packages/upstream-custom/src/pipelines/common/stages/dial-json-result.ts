import type { CustomAuthStyle, CustomPathOverrideKey } from '../../../config.ts';
import { customActionUrl, pathOverrideFor } from '../../../endpoints.ts';
import { customConfig } from '../lib/config.ts';
import { applyAuthAndContentType } from '../lib/headers.ts';
import { encodeJsonBody, parseCustomResult, type ResultDecoder } from '../lib/http.ts';
import type { HttpHeaders, HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import { optional, required, transform } from '@floway-dev/pipeline';
import {
  joinBaseAndPath,
  upstreamFactsFor,
  type ProtocolError,
  type ProtocolResult,
  type UpstreamModelSnapshot,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamResult,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

type ResultOnlyJsonOperation =
  | 'alphaSearch'
  | 'anthropicMessagesCountTokens'
  | 'openaiEmbeddings'
  | 'openaiResponsesCompact';

export interface DialJsonResultOptions<Op extends ResultOnlyJsonOperation> {
  readonly operation: Op;
  readonly pathKey: CustomPathOverrideKey;
  readonly pathSuffix?: string;
  readonly auth: CustomAuthStyle;
  readonly shapePayload?: (payload: UpstreamPayload<Op>) => object;
  readonly decodeResult: ResultDecoder<UpstreamResult<Op>>;
  readonly maxResultBodyBytes: number;
  readonly toOutcome: (outcome: ProtocolResult<UpstreamResult<Op>> | ProtocolError) => UpstreamOutcome<Op>;
}

export const createDialJsonResultStage = <Op extends ResultOnlyJsonOperation>(options: DialJsonResultOptions<Op>) => {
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
        const path = pathOverrideFor(config, options.pathKey);
        const url = options.pathSuffix === undefined
          ? joinBaseAndPath(config.baseUrl, path)
          : customActionUrl(config, path, options.pathSuffix).href;
        const body = options.shapePayload === undefined ? payload : options.shapePayload(payload);
        return {
          ...rest,
          'http.url': url,
          'http.method': 'POST',
          'http.headers': applyAuthAndContentType(rest['http.headers'], config, options.auth, 'application/json'),
          'http.body': encodeJsonBody({ ...body, model: rest.model.upstreamModelId }),
        };
      },
      response: async back => {
        const { 'http.error': failure, ...answer } = back;
        const parsed = await parseCustomResult(
          answer.http,
          failure,
          scope,
          options.decodeResult,
          options.maxResultBodyBytes,
          options.auth,
        );
        return { ...answer, http: parsed.http, outcome: options.toOutcome(parsed.outcome) };
      },
    })),
  });
};
