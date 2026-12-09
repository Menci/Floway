import type { CustomAuthStyle, CustomUpstreamConfig } from '../config.ts';
import {
  ANTHROPIC_VERSION,
  geminiGenerateContentPath,
  geminiModelIdOf,
  pathOverrideFor,
} from '../fetch.ts';
import { stampGeminiUsageModelKeyStage } from './chat/gemini-generate-content/stages/stamp-usage-model-key.ts';
import { filterCustomIngressHeadersStage } from './common/stages/filter-ingress-headers.ts';
import { parseCustomConfigStage } from './common/stages/parse-config.ts';
import { customOpSpace, type CustomExtraRequest, type CustomOpRequest } from './space.ts';
import {
  getHeaders,
  required,
  secret,
  type HttpHeaderEntry,
  type HttpHeaders,
  type Step,
} from '@floway-dev/pipeline';
import { DEFAULT_DECISION_PATHS, serializeDecisionRequest } from '@floway-dev/protocols/decision';
import type { GeminiCountTokensPayload } from '@floway-dev/protocols/gemini-generate-content';
import { serializeModelFieldOpenAIAudioTranscriptionRequest } from '@floway-dev/protocols/openai-audio';
import { serializeOpenAIImagesEditsRequest } from '@floway-dev/protocols/openai-images';
import { toCompactPayloadShape } from '@floway-dev/protocols/openai-responses';
import { DEFAULT_RERANK_PATHS, serializeRerankRequest } from '@floway-dev/protocols/rerank';
import {
  createBuildHttpRequestStage,
  decodeProtocolResponseStage,
  joinBaseAndPath,
  readHttpResponseStage,
  sendHttpStage,
  UPSTREAM_OP_SLUG,
  UPSTREAM_PIPELINE_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  type BuiltUpstreamHttpRequest,
  type UpstreamOp,
  type UpstreamPipeline,
  type UpstreamPipelineMap,
  type UpstreamPipelineRequest,
  type UpstreamResponse,
  type UpstreamServices,
} from '@floway-dev/upstream';

export const resolveCustomHeaders = (
  config: CustomUpstreamConfig,
  authStyle: CustomAuthStyle,
  inboundHeaders: HttpHeaders,
  options: {
    readonly anthropicBeta?: readonly string[];
  } = {},
): HttpHeaders => {
  const base: HttpHeaderEntry[] = [];
  if (config.apiKey !== '' && authStyle === 'x-api-key') {
    base.push(['x-api-key', secret(config.apiKey)]);
    base.push(['anthropic-version', ANTHROPIC_VERSION]);
  } else if (config.apiKey !== '' && authStyle === 'bearer') {
    base.push(['Authorization', secret(`Bearer ${config.apiKey}`)]);
  } else if (config.apiKey !== '' && authStyle === 'x-goog-api-key') {
    base.push(['x-goog-api-key', secret(config.apiKey)]);
  }
  base.push(['Content-Type', 'application/json']);

  // Group rules by normalized key so each configured name rebuilds its value
  // list in exact rule order: passthrough rules emit admitted client values and
  // configured rules emit plain operator-authored values.
  const valuesByKey = new Map<string, (string | null)[]>();
  for (const rule of config.ingressHeadersRules) {
    const values = valuesByKey.get(rule.key);
    if (values) values.push(rule.value);
    else valuesByKey.set(rule.key, [rule.value]);
  }

  const extra: HttpHeaderEntry[] = [];
  for (const [name, value] of inboundHeaders) {
    if (!valuesByKey.has(name.toLowerCase())) extra.push([name, value]);
  }
  for (const [key, values] of valuesByKey) {
    const admitted = getHeaders(inboundHeaders, key);
    for (const value of values) {
      if (value !== null) {
        extra.push([key, value]);
      } else {
        for (const clientValue of admitted) extra.push([key, clientValue]);
      }
    }
  }

  if (options.anthropicBeta !== undefined) {
    const withoutBeta = extra.filter(([name]) => name.toLowerCase() !== 'anthropic-beta');
    extra.length = 0;
    extra.push(...withoutBeta);
    if (options.anthropicBeta.length > 0) {
      extra.push(['anthropic-beta', options.anthropicBeta.join(',')]);
    }
  }

  if (extra.length === 0) return base;
  // Every name supplied by operator rules or protocol headers replaces the
  // default header line of the same name while keeping rule order and repeats.
  const supplied = new Set(extra.map(([name]) => name.toLowerCase()));
  return [...base.filter(([name]) => !supplied.has(name.toLowerCase())), ...extra];
};

const composeCustomPipeline = <Op extends UpstreamOp>(
  op: Op,
  build: (req: UpstreamPipelineRequest<Op> & CustomExtraRequest) => BuiltUpstreamHttpRequest,
  before: readonly Step<CustomOpRequest<Op>, UpstreamResponse<Op>, UpstreamServices>[] = [],
): UpstreamPipeline<Op, UpstreamServices> =>
  customOpSpace(op).compose(`custom:${UPSTREAM_OP_SLUG[op]}`, {
    request: UPSTREAM_PIPELINE_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      parseCustomConfigStage,
      filterCustomIngressHeadersStage,
      ...before,
      createBuildHttpRequestStage(op, build, {
        name: `custom:${UPSTREAM_OP_SLUG[op]}:build-http-request`,
        space: customOpSpace(op),
        needs: { 'custom.config': required },
        consumes: ['custom.config'],
      }),
      decodeProtocolResponseStage(op),
      readHttpResponseStage,
      sendHttpStage,
    ],
  });

export const customPipelines: UpstreamPipelineMap = {
  openaiChatCompletions: composeCustomPipeline(
    'openaiChatCompletions',
    ({ 'custom.config': config, model, payload, 'inbound.headers': inboundHeaders }) => ({
      url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/chat/completions')),
      method: 'POST',
      headers: resolveCustomHeaders(config, 'bearer', inboundHeaders),
      body: { kind: 'json', value: { ...payload, stream: true, model: model.upstreamModelId } },
    }),
  ),

  openaiResponses: composeCustomPipeline(
    'openaiResponses',
    ({ 'custom.config': config, model, payload, 'inbound.headers': inboundHeaders }) => ({
      url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/responses')),
      method: 'POST',
      headers: resolveCustomHeaders(config, 'bearer', inboundHeaders),
      body: { kind: 'json', value: { ...payload, stream: true, model: model.upstreamModelId } },
    }),
  ),

  openaiResponsesCompact: composeCustomPipeline(
    'openaiResponsesCompact',
    ({ 'custom.config': config, model, payload, 'inbound.headers': inboundHeaders }) => ({
      url: joinBaseAndPath(config.baseUrl, `${pathOverrideFor(config, '/responses')}/compact`),
      method: 'POST',
      headers: resolveCustomHeaders(config, 'bearer', inboundHeaders),
      body: { kind: 'json', value: { ...toCompactPayloadShape(payload), model: model.upstreamModelId } },
    }),
  ),

  anthropicMessages: composeCustomPipeline(
    'anthropicMessages',
    ({ 'custom.config': config, model, payload, 'inbound.headers': inboundHeaders }) => ({
      url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/messages')),
      method: 'POST',
      headers: resolveCustomHeaders(config, 'x-api-key', inboundHeaders, {
        anthropicBeta: payload.anthropicBeta,
      }),
      body: { kind: 'json', value: { ...payload.body, stream: true, model: model.upstreamModelId } },
    }),
  ),

  anthropicMessagesCountTokens: composeCustomPipeline(
    'anthropicMessagesCountTokens',
    ({ 'custom.config': config, model, payload, 'inbound.headers': inboundHeaders }) => ({
      url: joinBaseAndPath(config.baseUrl, `${pathOverrideFor(config, '/messages')}/count_tokens`),
      method: 'POST',
      headers: resolveCustomHeaders(config, 'x-api-key', inboundHeaders, {
        anthropicBeta: payload.anthropicBeta,
      }),
      body: { kind: 'json', value: { ...payload.body, model: model.upstreamModelId } },
    }),
  ),

  geminiGenerateContent: composeCustomPipeline(
    'geminiGenerateContent',
    ({ 'custom.config': config, model, payload, 'inbound.headers': inboundHeaders }) => {
      const modelId = geminiModelIdOf(model.upstreamModelId);
      return {
        url: joinBaseAndPath(config.baseUrl, geminiGenerateContentPath(config, modelId, 'streamGenerateContent')),
        method: 'POST',
        headers: resolveCustomHeaders(config, 'x-goog-api-key', inboundHeaders),
        body: { kind: 'json', value: payload },
      };
    },
    [stampGeminiUsageModelKeyStage],
  ),

  geminiGenerateContentCountTokens: composeCustomPipeline(
    'geminiGenerateContentCountTokens',
    ({ 'custom.config': config, model, payload, 'inbound.headers': inboundHeaders }) => {
      const modelId = geminiModelIdOf(model.upstreamModelId);
      // countTokens reads only `contents` or a whole `generateContentRequest`,
      // and rejects generate fields at its top level. The envelope counts the
      // system instruction, tools, and config too, and requires the model name.
      // https://ai.google.dev/api/tokens#method:-models.counttokens
      const request: GeminiCountTokensPayload = {
        generateContentRequest: { ...payload, model: `models/${modelId}` },
      };
      return {
        url: joinBaseAndPath(config.baseUrl, geminiGenerateContentPath(config, modelId, 'countTokens')),
        method: 'POST',
        headers: resolveCustomHeaders(config, 'x-goog-api-key', inboundHeaders),
        body: { kind: 'json', value: request },
      };
    },
  ),

  openaiCompletions: composeCustomPipeline(
    'openaiCompletions',
    ({ 'custom.config': config, model, payload, 'inbound.headers': inboundHeaders }) => ({
      url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/completions')),
      method: 'POST',
      headers: resolveCustomHeaders(config, 'bearer', inboundHeaders),
      body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
    }),
  ),

  openaiEmbeddings: composeCustomPipeline(
    'openaiEmbeddings',
    ({ 'custom.config': config, model, payload, 'inbound.headers': inboundHeaders }) => ({
      url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/embeddings')),
      method: 'POST',
      headers: resolveCustomHeaders(config, 'bearer', inboundHeaders),
      body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
    }),
  ),

  openaiImagesGenerations: composeCustomPipeline(
    'openaiImagesGenerations',
    ({ 'custom.config': config, model, payload, 'inbound.headers': inboundHeaders }) => ({
      url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/images/generations')),
      method: 'POST',
      headers: resolveCustomHeaders(config, 'bearer', inboundHeaders),
      body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
    }),
  ),

  openaiImagesEdits: composeCustomPipeline(
    'openaiImagesEdits',
    ({ 'custom.config': config, model, payload, 'inbound.headers': inboundHeaders }) => ({
      url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/images/edits')),
      method: 'POST',
      headers: resolveCustomHeaders(config, 'bearer', inboundHeaders),
      body: serializeOpenAIImagesEditsRequest(payload, model.upstreamModelId),
    }),
  ),

  openaiAudioTranscriptions: composeCustomPipeline(
    'openaiAudioTranscriptions',
    ({ 'custom.config': config, model, payload, 'inbound.headers': inboundHeaders }) => ({
      url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/audio/transcriptions')),
      method: 'POST',
      headers: resolveCustomHeaders(config, 'bearer', inboundHeaders),
      body: serializeModelFieldOpenAIAudioTranscriptionRequest(payload, model.upstreamModelId),
    }),
  ),

  rerank: composeCustomPipeline(
    'rerank',
    ({ 'custom.config': config, model, payload, 'inbound.headers': inboundHeaders }) => {
      const target = model.rerankTarget;
      if (target === undefined) throw new Error(`Rerank model ${model.id} has no outbound target`);
      const path = target.path ?? DEFAULT_RERANK_PATHS[target.protocol];
      return {
        url: joinBaseAndPath(config.baseUrl, path),
        method: 'POST',
        headers: resolveCustomHeaders(config, 'bearer', inboundHeaders),
        body: { kind: 'json', value: serializeRerankRequest(target.protocol, model.upstreamModelId, payload) },
      };
    },
  ),

  decision: composeCustomPipeline(
    'decision',
    ({ 'custom.config': config, model, payload, 'inbound.headers': inboundHeaders }) => {
      const target = model.decisionTarget;
      if (target === undefined) throw new Error(`Decision model ${model.id} has no outbound target`);
      const path = target.path ?? DEFAULT_DECISION_PATHS[target.protocol];
      return {
        url: joinBaseAndPath(config.baseUrl, path),
        method: 'POST',
        headers: resolveCustomHeaders(config, 'bearer', inboundHeaders),
        body: { kind: 'json', value: serializeDecisionRequest(target.protocol, model.upstreamModelId, payload) },
      };
    },
  ),

  alphaSearch: composeCustomPipeline(
    'alphaSearch',
    ({ 'custom.config': config, model, payload, 'inbound.headers': inboundHeaders }) => ({
      url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/alpha/search')),
      method: 'POST',
      headers: resolveCustomHeaders(config, 'bearer', inboundHeaders),
      body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
    }),
  ),
};
