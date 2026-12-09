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
import { required } from '@floway-dev/pipeline';
import { DEFAULT_DECISION_PATHS, serializeDecisionRequest } from '@floway-dev/protocols/decision';
import type { GeminiCountTokensPayload } from '@floway-dev/protocols/gemini-generate-content';
import { serializeModelFieldOpenAIAudioTranscriptionRequest } from '@floway-dev/protocols/openai-audio';
import { serializeOpenAIImagesEditsRequest } from '@floway-dev/protocols/openai-images';
import { toCompactPayloadShape } from '@floway-dev/protocols/openai-responses';
import { DEFAULT_RERANK_PATHS, serializeRerankRequest } from '@floway-dev/protocols/rerank';
import {
  attachAnthropicBetaHeaderStages,
  createDecodeProtocolResponseStage,
  createPrepareRequestStage,
  joinBaseAndPath,
  readHttpResponseStage,
  sendHttpStage,
  UPSTREAM_ANTHROPIC_REQUEST,
  UPSTREAM_OPS,
  UPSTREAM_PIPELINE_RESPONSE,
  UPSTREAM_REQUEST,
  upstreamOpSpaces,
  type OutboundHttpRequest,
  type PrepareRequestInput,
  type UpstreamOp,
  type UpstreamPipelineMap,
} from '@floway-dev/upstream';

const prepareCustomRequest = <Op extends UpstreamOp>(
  op: Op,
  prepare: (input: PrepareRequestInput<Op>, config: CustomUpstreamConfig) => OutboundHttpRequest,
) =>
  createPrepareRequestStage(op, {
    name: `custom:${UPSTREAM_OPS[op].slug}:prepare-request`,
    prepare: input => prepare(input, parseCustomConfigFromSnapshot(input.upstream)),
  });

export const customPipelines = {
  alphaSearch: upstreamOpSpaces.alphaSearch.compose(`custom:${UPSTREAM_OPS.alphaSearch.slug}`, {
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      customFilterInboundHeadersStage,
      prepareCustomRequest('alphaSearch', ({ model, payload, headers }, config) => ({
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

  openaiCompletions: upstreamOpSpaces.openaiCompletions.compose(`custom:${UPSTREAM_OPS.openaiCompletions.slug}`, {
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      customFilterInboundHeadersStage,
      prepareCustomRequest('openaiCompletions', ({ model, payload, headers }, config) => ({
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

  openaiChatCompletions: upstreamOpSpaces.openaiChatCompletions.compose(
    `custom:${UPSTREAM_OPS.openaiChatCompletions.slug}`,
    {
      request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
      response: UPSTREAM_PIPELINE_RESPONSE,
      stages: [
        customFilterInboundHeadersStage,
        prepareCustomRequest('openaiChatCompletions', ({ model, payload, headers }, config) => ({
          url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/chat/completions')),
          method: 'POST',
          headers: applyCustomProtocolHeaders(config, 'bearer', headers),
          body: { kind: 'json', value: { ...payload, stream: true, model: model.upstreamModelId } },
        })),
        createDecodeProtocolResponseStage('openaiChatCompletions'),
        readHttpResponseStage,
        sendHttpStage,
      ],
    },
  ),

  openaiResponses: upstreamOpSpaces.openaiResponses.compose(`custom:${UPSTREAM_OPS.openaiResponses.slug}`, {
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      customFilterInboundHeadersStage,
      prepareCustomRequest('openaiResponses', ({ model, payload, headers }, config) => ({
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

  openaiResponsesCompact: upstreamOpSpaces.openaiResponsesCompact.compose(
    `custom:${UPSTREAM_OPS.openaiResponsesCompact.slug}`,
    {
      request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
      response: UPSTREAM_PIPELINE_RESPONSE,
      stages: [
        customFilterInboundHeadersStage,
        prepareCustomRequest('openaiResponsesCompact', ({ model, payload, headers }, config) => ({
          url: joinBaseAndPath(config.baseUrl, derivedPathFor(config, '/responses', '/compact')),
          method: 'POST',
          headers: applyCustomProtocolHeaders(config, 'bearer', headers),
          body: { kind: 'json', value: { ...toCompactPayloadShape(payload), model: model.upstreamModelId } },
        })),
        createDecodeProtocolResponseStage('openaiResponsesCompact'),
        readHttpResponseStage,
        sendHttpStage,
      ],
    },
  ),

  anthropicMessages: upstreamOpSpaces.anthropicMessages.compose(`custom:${UPSTREAM_OPS.anthropicMessages.slug}`, {
    request: { ...UPSTREAM_ANTHROPIC_REQUEST, 'inbound.http.headers': required },
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      customFilterInboundHeadersStage,
      prepareCustomRequest('anthropicMessages', ({ model, payload, headers }, config) => ({
        url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/messages')),
        method: 'POST',
        headers: applyCustomProtocolHeaders(config, 'x-api-key', headers),
        body: { kind: 'json', value: { ...payload, stream: true, model: model.upstreamModelId } },
      })),
      attachAnthropicBetaHeaderStages.anthropicMessages,
      createDecodeProtocolResponseStage('anthropicMessages'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  anthropicMessagesCountTokens: upstreamOpSpaces.anthropicMessagesCountTokens.compose(
    `custom:${UPSTREAM_OPS.anthropicMessagesCountTokens.slug}`,
    {
      request: { ...UPSTREAM_ANTHROPIC_REQUEST, 'inbound.http.headers': required },
      response: UPSTREAM_PIPELINE_RESPONSE,
      stages: [
        customFilterInboundHeadersStage,
        prepareCustomRequest('anthropicMessagesCountTokens', ({ model, payload, headers }, config) => ({
          url: joinBaseAndPath(config.baseUrl, derivedPathFor(config, '/messages', '/count_tokens')),
          method: 'POST',
          headers: applyCustomProtocolHeaders(config, 'x-api-key', headers),
          body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
        })),
        attachAnthropicBetaHeaderStages.anthropicMessagesCountTokens,
        createDecodeProtocolResponseStage('anthropicMessagesCountTokens'),
        readHttpResponseStage,
        sendHttpStage,
      ],
    },
  ),

  geminiGenerateContent: upstreamOpSpaces.geminiGenerateContent.compose(
    `custom:${UPSTREAM_OPS.geminiGenerateContent.slug}`,
    {
      request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
      response: UPSTREAM_PIPELINE_RESPONSE,
      stages: [
        customFilterInboundHeadersStage,
        customNormalizeGeminiModelStage,
        prepareCustomRequest('geminiGenerateContent', ({ model, payload, headers }, config) => ({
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
    },
  ),

  geminiGenerateContentCountTokens: upstreamOpSpaces.geminiGenerateContentCountTokens.compose(
    `custom:${UPSTREAM_OPS.geminiGenerateContentCountTokens.slug}`,
    {
      request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
      response: UPSTREAM_PIPELINE_RESPONSE,
      stages: [
        customFilterInboundHeadersStage,
        customNormalizeGeminiModelStage,
        prepareCustomRequest('geminiGenerateContentCountTokens', ({ model, payload, headers }, config) => {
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
    },
  ),

  openaiEmbeddings: upstreamOpSpaces.openaiEmbeddings.compose(`custom:${UPSTREAM_OPS.openaiEmbeddings.slug}`, {
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      customFilterInboundHeadersStage,
      prepareCustomRequest('openaiEmbeddings', ({ model, payload, headers }, config) => ({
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

  openaiImagesGenerations: upstreamOpSpaces.openaiImagesGenerations.compose(
    `custom:${UPSTREAM_OPS.openaiImagesGenerations.slug}`,
    {
      request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
      response: UPSTREAM_PIPELINE_RESPONSE,
      stages: [
        customFilterInboundHeadersStage,
        prepareCustomRequest('openaiImagesGenerations', ({ model, payload, headers }, config) => ({
          url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/images/generations')),
          method: 'POST',
          headers: applyCustomProtocolHeaders(config, 'bearer', headers),
          body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
        })),
        createDecodeProtocolResponseStage('openaiImagesGenerations'),
        readHttpResponseStage,
        sendHttpStage,
      ],
    },
  ),

  openaiImagesEdits: upstreamOpSpaces.openaiImagesEdits.compose(`custom:${UPSTREAM_OPS.openaiImagesEdits.slug}`, {
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      customFilterInboundHeadersStage,
      prepareCustomRequest('openaiImagesEdits', ({ model, payload, headers }, config) => {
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

  openaiAudioTranscriptions: upstreamOpSpaces.openaiAudioTranscriptions.compose(
    `custom:${UPSTREAM_OPS.openaiAudioTranscriptions.slug}`,
    {
      request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
      response: UPSTREAM_PIPELINE_RESPONSE,
      stages: [
        customFilterInboundHeadersStage,
        prepareCustomRequest('openaiAudioTranscriptions', ({ model, payload, headers }, config) => {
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
    },
  ),

  rerank: upstreamOpSpaces.rerank.compose(`custom:${UPSTREAM_OPS.rerank.slug}`, {
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      customFilterInboundHeadersStage,
      prepareCustomRequest('rerank', ({ model, payload, headers }, config) => {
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

  decision: upstreamOpSpaces.decision.compose(`custom:${UPSTREAM_OPS.decision.slug}`, {
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      customFilterInboundHeadersStage,
      prepareCustomRequest('decision', ({ model, payload, headers }, config) => {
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
