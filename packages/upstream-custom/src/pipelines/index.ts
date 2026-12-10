import type { CustomUpstreamConfig } from '../config.ts';
import {
  derivedPathFor,
  geminiGenerateContentPath,
  pathOverrideFor,
} from '../fetch.ts';
import { parseCustomConfigFromSnapshot } from './lib/config.ts';
import { applyCustomProtocolHeaders } from './lib/headers.ts';
import { customFilterInboundHeadersStage } from './stages/filter-inbound-headers.ts';
import { customNormalizeGeminiModelStage } from './stages/normalize-gemini-model.ts';
import { compose, required } from '@floway-dev/pipeline';
import { DEFAULT_DECISION_PATHS, serializeDecisionRequest } from '@floway-dev/protocols/decision';
import type { GeminiCountTokensPayload } from '@floway-dev/protocols/gemini-generate-content';
import { serializeModelFieldOpenAIAudioTranscriptionRequest } from '@floway-dev/protocols/openai-audio';
import { serializeOpenAIImagesEditsRequest } from '@floway-dev/protocols/openai-images';
import { toCompactPayloadShape } from '@floway-dev/protocols/openai-responses';
import { DEFAULT_RERANK_PATHS, serializeRerankRequest } from '@floway-dev/protocols/rerank';
import {
  attachAnthropicBetaHeaderStage,
  createBuildHttpRequestStage,
  createDecodeProtocolResponseStage,
  inboundHttpHeadersSpace,
  joinBaseAndPath,
  protocolOpSpaces,
  readHttpResponseStage,
  sendHttpStage,
  UPSTREAM_ANTHROPIC_REQUEST,
  UPSTREAM_OPS,
  UPSTREAM_PIPELINE_RESPONSE,
  UPSTREAM_REQUEST,
  upstreamBaseSpace,
  type BuildHttpRequestInput,
  type OutboundHttpRequest,
  type UpstreamOp,
  type UpstreamPipelineMap,
} from '@floway-dev/upstream';

const buildCustomHttpRequest = <Op extends UpstreamOp>(
  op: Op,
  build: (input: BuildHttpRequestInput<Op>, config: CustomUpstreamConfig) => OutboundHttpRequest,
) =>
  createBuildHttpRequestStage(op, {
    name: `custom:${UPSTREAM_OPS[op].slug}:build-http-request`,
    build: input => build(input, parseCustomConfigFromSnapshot(input.upstream)),
  });

export const customPipelines = {
  alphaSearch: compose({
    name: `custom:${UPSTREAM_OPS.alphaSearch.slug}`,
    spaces: [upstreamBaseSpace, inboundHttpHeadersSpace, protocolOpSpaces.alphaSearch],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      customFilterInboundHeadersStage,
      buildCustomHttpRequest('alphaSearch', ({ model, payload, headers }, config) => ({
        url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/alpha/search')),
        method: 'POST',
        headers: applyCustomProtocolHeaders(config, 'bearer', headers),
        body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
      })),
      createDecodeProtocolResponseStage('alphaSearch'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  openaiCompletions: compose({
    name: `custom:${UPSTREAM_OPS.openaiCompletions.slug}`,
    spaces: [upstreamBaseSpace, inboundHttpHeadersSpace, protocolOpSpaces.openaiCompletions],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      customFilterInboundHeadersStage,
      buildCustomHttpRequest('openaiCompletions', ({ model, payload, headers }, config) => ({
        url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/completions')),
        method: 'POST',
        headers: applyCustomProtocolHeaders(config, 'bearer', headers),
        body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
      })),
      createDecodeProtocolResponseStage('openaiCompletions'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  openaiChatCompletions: compose({
    name: `custom:${UPSTREAM_OPS.openaiChatCompletions.slug}`,
    spaces: [upstreamBaseSpace, inboundHttpHeadersSpace, protocolOpSpaces.openaiChatCompletions],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      customFilterInboundHeadersStage,
      buildCustomHttpRequest('openaiChatCompletions', ({ model, payload, headers }, config) => ({
        url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/chat/completions')),
        method: 'POST',
        headers: applyCustomProtocolHeaders(config, 'bearer', headers),
        body: { kind: 'json', value: { ...payload, stream: true, model: model.upstreamModelId } },
      })),
      createDecodeProtocolResponseStage('openaiChatCompletions'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  openaiResponses: compose({
    name: `custom:${UPSTREAM_OPS.openaiResponses.slug}`,
    spaces: [upstreamBaseSpace, inboundHttpHeadersSpace, protocolOpSpaces.openaiResponses],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      customFilterInboundHeadersStage,
      buildCustomHttpRequest('openaiResponses', ({ model, payload, headers }, config) => ({
        url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/responses')),
        method: 'POST',
        headers: applyCustomProtocolHeaders(config, 'bearer', headers),
        body: { kind: 'json', value: { ...payload, stream: true, model: model.upstreamModelId } },
      })),
      createDecodeProtocolResponseStage('openaiResponses'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  openaiResponsesCompact: compose({
    name: `custom:${UPSTREAM_OPS.openaiResponsesCompact.slug}`,
    spaces: [upstreamBaseSpace, inboundHttpHeadersSpace, protocolOpSpaces.openaiResponsesCompact],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      customFilterInboundHeadersStage,
      buildCustomHttpRequest('openaiResponsesCompact', ({ model, payload, headers }, config) => ({
        url: joinBaseAndPath(config.baseUrl, derivedPathFor(config, '/responses', '/compact')),
        method: 'POST',
        headers: applyCustomProtocolHeaders(config, 'bearer', headers),
        body: { kind: 'json', value: { ...toCompactPayloadShape(payload), model: model.upstreamModelId } },
      })),
      createDecodeProtocolResponseStage('openaiResponsesCompact'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  anthropicMessages: compose({
    name: `custom:${UPSTREAM_OPS.anthropicMessages.slug}`,
    spaces: [upstreamBaseSpace, inboundHttpHeadersSpace, protocolOpSpaces.anthropicMessages],
    request: { ...UPSTREAM_ANTHROPIC_REQUEST, 'inbound.http.headers': required },
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      customFilterInboundHeadersStage,
      buildCustomHttpRequest('anthropicMessages', ({ model, payload, headers }, config) => ({
        url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/messages')),
        method: 'POST',
        headers: applyCustomProtocolHeaders(config, 'x-api-key', headers),
        body: { kind: 'json', value: { ...payload, stream: true, model: model.upstreamModelId } },
      })),
      attachAnthropicBetaHeaderStage,
      createDecodeProtocolResponseStage('anthropicMessages'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  anthropicMessagesCountTokens: compose({
    name: `custom:${UPSTREAM_OPS.anthropicMessagesCountTokens.slug}`,
    spaces: [upstreamBaseSpace, inboundHttpHeadersSpace, protocolOpSpaces.anthropicMessagesCountTokens],
    request: { ...UPSTREAM_ANTHROPIC_REQUEST, 'inbound.http.headers': required },
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      customFilterInboundHeadersStage,
      buildCustomHttpRequest('anthropicMessagesCountTokens', ({ model, payload, headers }, config) => ({
        url: joinBaseAndPath(config.baseUrl, derivedPathFor(config, '/messages', '/count_tokens')),
        method: 'POST',
        headers: applyCustomProtocolHeaders(config, 'x-api-key', headers),
        body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
      })),
      attachAnthropicBetaHeaderStage,
      createDecodeProtocolResponseStage('anthropicMessagesCountTokens'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  geminiGenerateContent: compose({
    name: `custom:${UPSTREAM_OPS.geminiGenerateContent.slug}`,
    spaces: [upstreamBaseSpace, inboundHttpHeadersSpace, protocolOpSpaces.geminiGenerateContent],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      customFilterInboundHeadersStage,
      customNormalizeGeminiModelStage,
      buildCustomHttpRequest('geminiGenerateContent', ({ model, payload, headers }, config) => ({
        url: joinBaseAndPath(
          config.baseUrl,
          geminiGenerateContentPath(config, model.upstreamModelId, 'streamGenerateContent'),
        ),
        method: 'POST',
        headers: applyCustomProtocolHeaders(config, 'x-goog-api-key', headers),
        body: { kind: 'json', value: payload },
      })),
      createDecodeProtocolResponseStage('geminiGenerateContent'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  geminiGenerateContentCountTokens: compose({
    name: `custom:${UPSTREAM_OPS.geminiGenerateContentCountTokens.slug}`,
    spaces: [upstreamBaseSpace, inboundHttpHeadersSpace, protocolOpSpaces.geminiGenerateContentCountTokens],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      customFilterInboundHeadersStage,
      customNormalizeGeminiModelStage,
      buildCustomHttpRequest('geminiGenerateContentCountTokens', ({ model, payload, headers }, config) => {
        // countTokens reads only `contents` or a whole `generateContentRequest`,
        // and rejects generate fields at its top level. The envelope counts the
        // system instruction, tools, and config too, and requires the model name.
        // https://ai.google.dev/api/tokens#method:-models.counttokens
        const request: GeminiCountTokensPayload = {
          generateContentRequest: { ...payload, model: `models/${model.upstreamModelId}` },
        };
        return {
          url: joinBaseAndPath(config.baseUrl, geminiGenerateContentPath(config, model.upstreamModelId, 'countTokens')),
          method: 'POST',
          headers: applyCustomProtocolHeaders(config, 'x-goog-api-key', headers),
          body: { kind: 'json', value: request },
        };
      }),
      createDecodeProtocolResponseStage('geminiGenerateContentCountTokens'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  openaiEmbeddings: compose({
    name: `custom:${UPSTREAM_OPS.openaiEmbeddings.slug}`,
    spaces: [upstreamBaseSpace, inboundHttpHeadersSpace, protocolOpSpaces.openaiEmbeddings],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      customFilterInboundHeadersStage,
      buildCustomHttpRequest('openaiEmbeddings', ({ model, payload, headers }, config) => ({
        url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/embeddings')),
        method: 'POST',
        headers: applyCustomProtocolHeaders(config, 'bearer', headers),
        body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
      })),
      createDecodeProtocolResponseStage('openaiEmbeddings'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  openaiImagesGenerations: compose({
    name: `custom:${UPSTREAM_OPS.openaiImagesGenerations.slug}`,
    spaces: [upstreamBaseSpace, inboundHttpHeadersSpace, protocolOpSpaces.openaiImagesGenerations],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      customFilterInboundHeadersStage,
      buildCustomHttpRequest('openaiImagesGenerations', ({ model, payload, headers }, config) => ({
        url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/images/generations')),
        method: 'POST',
        headers: applyCustomProtocolHeaders(config, 'bearer', headers),
        body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
      })),
      createDecodeProtocolResponseStage('openaiImagesGenerations'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  openaiImagesEdits: compose({
    name: `custom:${UPSTREAM_OPS.openaiImagesEdits.slug}`,
    spaces: [upstreamBaseSpace, inboundHttpHeadersSpace, protocolOpSpaces.openaiImagesEdits],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      customFilterInboundHeadersStage,
      buildCustomHttpRequest('openaiImagesEdits', ({ model, payload, headers }, config) => {
        const body = serializeOpenAIImagesEditsRequest(payload, model.upstreamModelId);
        return {
          url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/images/edits')),
          method: 'POST',
          headers: applyCustomProtocolHeaders(config, 'bearer', headers, { bodyKind: body.kind }),
          body,
        };
      }),
      createDecodeProtocolResponseStage('openaiImagesEdits'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  openaiAudioTranscriptions: compose({
    name: `custom:${UPSTREAM_OPS.openaiAudioTranscriptions.slug}`,
    spaces: [upstreamBaseSpace, inboundHttpHeadersSpace, protocolOpSpaces.openaiAudioTranscriptions],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      customFilterInboundHeadersStage,
      buildCustomHttpRequest('openaiAudioTranscriptions', ({ model, payload, headers }, config) => {
        const body = serializeModelFieldOpenAIAudioTranscriptionRequest(payload, model.upstreamModelId);
        return {
          url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/audio/transcriptions')),
          method: 'POST',
          headers: applyCustomProtocolHeaders(config, 'bearer', headers, { bodyKind: body.kind }),
          body,
        };
      }),
      createDecodeProtocolResponseStage('openaiAudioTranscriptions'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  rerank: compose({
    name: `custom:${UPSTREAM_OPS.rerank.slug}`,
    spaces: [upstreamBaseSpace, inboundHttpHeadersSpace, protocolOpSpaces.rerank],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      customFilterInboundHeadersStage,
      buildCustomHttpRequest('rerank', ({ model, payload, headers }, config) => {
        const target = model.rerankTarget;
        if (target === undefined) throw new Error(`Rerank model ${model.id} has no outbound target`);
        const path = target.path ?? DEFAULT_RERANK_PATHS[target.protocol];
        return {
          url: joinBaseAndPath(config.baseUrl, path),
          method: 'POST',
          headers: applyCustomProtocolHeaders(config, 'bearer', headers),
          body: { kind: 'json', value: serializeRerankRequest(target.protocol, model.upstreamModelId, payload) },
        };
      }),
      createDecodeProtocolResponseStage('rerank'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  decision: compose({
    name: `custom:${UPSTREAM_OPS.decision.slug}`,
    spaces: [upstreamBaseSpace, inboundHttpHeadersSpace, protocolOpSpaces.decision],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      customFilterInboundHeadersStage,
      buildCustomHttpRequest('decision', ({ model, payload, headers }, config) => {
        const target = model.decisionTarget;
        if (target === undefined) throw new Error(`Decision model ${model.id} has no outbound target`);
        const path = target.path ?? DEFAULT_DECISION_PATHS[target.protocol];
        return {
          url: joinBaseAndPath(config.baseUrl, path),
          method: 'POST',
          headers: applyCustomProtocolHeaders(config, 'bearer', headers),
          body: { kind: 'json', value: serializeDecisionRequest(target.protocol, model.upstreamModelId, payload) },
        };
      }),
      createDecodeProtocolResponseStage('decision'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),
} satisfies UpstreamPipelineMap;
