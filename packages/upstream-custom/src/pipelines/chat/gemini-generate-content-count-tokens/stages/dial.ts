import { bareGeminiModelId, geminiGenerateContentUrl } from '../../../../endpoints.ts';
import { customConfig } from '../../../common/lib/config.ts';
import { applyAuthAndContentType } from '../../../common/lib/headers.ts';
import {
  COUNT_RESULT_BODY_BYTES,
  decodeJsonWithRawNumbers,
  encodeJsonBody,
  nullableCountResult,
  parseCustomResult,
} from '../../../common/lib/http.ts';
import type { HttpHeaders, HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import { optional, required, transform } from '@floway-dev/pipeline';
import {
  decodeGeminiGenerateContentCountTokensResult,
  type GeminiGenerateContentCountTokensPayload,
} from '@floway-dev/protocols/gemini-generate-content';
import {
  upstreamFactsFor,
  type UpstreamModelSnapshot,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const { defineStage } = upstreamFactsFor<'geminiGenerateContentCountTokens'>();

export const geminiGenerateContentCountTokensDial = defineStage({
  name: 'custom.geminiGenerateContentCountTokens.dial',
  through: {
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<UpstreamPayload<'geminiGenerateContentCountTokens'>>(),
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
        outcome: required<UpstreamOutcome<'geminiGenerateContentCountTokens'>>(),
      },
      consumes: ['http.error'],
    },
  },
  execute: transform(scope => ({
    request: facts => {
      const { payload, ...rest } = facts;
      const config = customConfig(rest.upstream);
      const modelId = bareGeminiModelId(rest.model.upstreamModelId);
      const url = geminiGenerateContentUrl(config, modelId, 'countTokens').href;
      return {
        ...rest,
        'http.url': url,
        'http.method': 'POST',
        'http.headers': applyAuthAndContentType(rest['http.headers'], config, 'x-goog-api-key', 'application/json'),
        'http.body': encodeJsonBody(geminiCountTokensBody(payload, modelId)),
      };
    },
    response: async back => {
      const { 'http.error': failure, ...answer } = back;
      const parsed = await parseCustomResult(
        answer.http,
        failure,
        scope,
        nullableCountResult(decodeJsonWithRawNumbers(decodeGeminiGenerateContentCountTokensResult)),
        COUNT_RESULT_BODY_BYTES,
        'x-goog-api-key',
      );
      return { ...answer, http: parsed.http, outcome: parsed.outcome };
    },
  })),
});

// The full request includes system instructions, tools, and generation configuration in the count.
// https://ai.google.dev/api/tokens#method:-models.counttokens
const geminiCountTokensBody = (
  { contents, generateContentRequest }: GeminiGenerateContentCountTokensPayload,
  modelId: string,
): GeminiGenerateContentCountTokensPayload => {
  const model = `models/${modelId}`;
  if (generateContentRequest !== undefined) return { generateContentRequest: { ...generateContentRequest, model } };
  if (contents === undefined) throw new Error('Gemini countTokens requires contents or generateContentRequest');
  return { generateContentRequest: { contents, model } };
};
