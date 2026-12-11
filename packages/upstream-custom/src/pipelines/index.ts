import { parseCustomConfigFromSnapshot, type CustomUpstreamConfig } from '../config.ts';
import {
  derivedPathFor,
  geminiGenerateContentPath,
  pathOverrideFor,
} from '../fetch.ts';
import { applyCustomProtocolHeaders } from './lib/headers.ts';
import { customFilterInboundHeadersStage } from './stages/filter-inbound-headers.ts';
import { customNormalizeGeminiModelStage } from './stages/normalize-gemini-model.ts';
import { compose, required } from '@floway-dev/pipeline';
import type { DecisionTarget, RerankTarget } from '@floway-dev/protocols/common';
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
  joinBaseAndPath,
  protocolOpSpaces,
  readHttpResponseStage,
  sendHttpStage,
  UPSTREAM_ANTHROPIC_REQUEST,
  UPSTREAM_DECISION_REQUEST,
  UPSTREAM_RERANK_REQUEST,
  PROTOCOL_OPS,
  OPERATION_RESPONSE,
  UPSTREAM_REQUEST,
  upstreamSpace,
  type BuildHttpRequestInput,
  type OutboundHttpRequest,
  type ProtocolOp,
  type UpstreamPipelineMap,
} from '@floway-dev/upstream';

const buildCustomHttpRequest = <Op extends ProtocolOp>(
  op: Op,
  build: (input: BuildHttpRequestInput<Op>, config: CustomUpstreamConfig) => OutboundHttpRequest,
) =>
  createBuildHttpRequestStage(op, {
    name: `custom:${PROTOCOL_OPS[op].slug}:build-http-request`,
    build: input => build(input, parseCustomConfigFromSnapshot(input.upstream)),
  });

export const customPipelines = {
  alphaSearch: compose({
    name: `custom:${PROTOCOL_OPS.alphaSearch.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.alphaSearch],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: OPERATION_RESPONSE,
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
    name: `custom:${PROTOCOL_OPS.openaiCompletions.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.openaiCompletions],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: OPERATION_RESPONSE,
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
    name: `custom:${PROTOCOL_OPS.openaiChatCompletions.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.openaiChatCompletions],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: OPERATION_RESPONSE,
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
    name: `custom:${PROTOCOL_OPS.openaiResponses.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.openaiResponses],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: OPERATION_RESPONSE,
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
    name: `custom:${PROTOCOL_OPS.openaiResponsesCompact.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.openaiResponsesCompact],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: OPERATION_RESPONSE,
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
    name: `custom:${PROTOCOL_OPS.anthropicMessages.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.anthropicMessages],
    request: { ...UPSTREAM_ANTHROPIC_REQUEST, 'inbound.http.headers': required },
    response: OPERATION_RESPONSE,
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
    name: `custom:${PROTOCOL_OPS.anthropicMessagesCountTokens.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.anthropicMessagesCountTokens],
    request: { ...UPSTREAM_ANTHROPIC_REQUEST, 'inbound.http.headers': required },
    response: OPERATION_RESPONSE,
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
    name: `custom:${PROTOCOL_OPS.geminiGenerateContent.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.geminiGenerateContent],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: OPERATION_RESPONSE,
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
    name: `custom:${PROTOCOL_OPS.geminiGenerateContentCountTokens.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.geminiGenerateContentCountTokens],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: OPERATION_RESPONSE,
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
    name: `custom:${PROTOCOL_OPS.openaiEmbeddings.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.openaiEmbeddings],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: OPERATION_RESPONSE,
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
    name: `custom:${PROTOCOL_OPS.openaiImagesGenerations.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.openaiImagesGenerations],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: OPERATION_RESPONSE,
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
    name: `custom:${PROTOCOL_OPS.openaiImagesEdits.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.openaiImagesEdits],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: OPERATION_RESPONSE,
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
    name: `custom:${PROTOCOL_OPS.openaiAudioTranscriptions.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.openaiAudioTranscriptions],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: OPERATION_RESPONSE,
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
    name: `custom:${PROTOCOL_OPS.rerank.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.rerank],
    request: { ...UPSTREAM_RERANK_REQUEST, 'inbound.http.headers': required },
    response: OPERATION_RESPONSE,
    stages: [
      customFilterInboundHeadersStage,
      createBuildHttpRequestStage('rerank', {
        name: `custom:${PROTOCOL_OPS.rerank.slug}:build-http-request`,
        needs: { rerankTarget: required<RerankTarget>() },
        build: ({ upstream, model, payload, headers, rerankTarget }) => {
          const config = parseCustomConfigFromSnapshot(upstream);
          const path = rerankTarget.path ?? DEFAULT_RERANK_PATHS[rerankTarget.protocol];
          return {
            url: joinBaseAndPath(config.baseUrl, path),
            method: 'POST',
            headers: applyCustomProtocolHeaders(config, 'bearer', headers),
            body: { kind: 'json', value: serializeRerankRequest(rerankTarget.protocol, model.upstreamModelId, payload) },
          };
        },
      }),
      createDecodeProtocolResponseStage('rerank'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  decision: compose({
    name: `custom:${PROTOCOL_OPS.decision.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.decision],
    request: { ...UPSTREAM_DECISION_REQUEST, 'inbound.http.headers': required },
    response: OPERATION_RESPONSE,
    stages: [
      customFilterInboundHeadersStage,
      createBuildHttpRequestStage('decision', {
        name: `custom:${PROTOCOL_OPS.decision.slug}:build-http-request`,
        needs: { decisionTarget: required<DecisionTarget>() },
        build: ({ upstream, model, payload, headers, decisionTarget }) => {
          const config = parseCustomConfigFromSnapshot(upstream);
          const path = decisionTarget.path ?? DEFAULT_DECISION_PATHS[decisionTarget.protocol];
          return {
            url: joinBaseAndPath(config.baseUrl, path),
            method: 'POST',
            headers: applyCustomProtocolHeaders(config, 'bearer', headers),
            body: { kind: 'json', value: serializeDecisionRequest(decisionTarget.protocol, model.upstreamModelId, payload) },
          };
        },
      }),
      createDecodeProtocolResponseStage('decision'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),
} satisfies UpstreamPipelineMap;
