import { parseCustomConfigFromSnapshot, type CustomUpstreamConfig } from '../config.ts';
import {
  derivedPathFor,
  geminiGenerateContentPath,
  pathOverrideFor,
} from '../fetch.ts';
import { applyCustomProtocolHeaders } from './lib/headers.ts';
import { customClaudeCodeProfileStage } from './stages/claude-code-profile.ts';
import { customAnthropicMessagesFilterInboundHeadersStage, customFilterInboundHeadersStage } from './stages/filter-inbound-headers.ts';
import { customNormalizeGeminiModelStage } from './stages/normalize-gemini-model.ts';
import type { TextValue } from '@floway-dev/json-shared';
import { compose, required } from '@floway-dev/pipeline';
import { DEFAULT_DECISION_PATHS } from '@floway-dev/protocols/decision';
import type { GeminiCountTokensPayload } from '@floway-dev/protocols/gemini-generate-content';
import { serializeModelFieldOpenAIAudioTranscriptionRequest } from '@floway-dev/protocols/openai-audio';
import { serializeOpenAIImagesEditsRequest } from '@floway-dev/protocols/openai-images';
import { buildOpenAIResponsesWebSocketBody, toCompactPayloadShape } from '@floway-dev/protocols/openai-responses';
import { DEFAULT_RERANK_PATHS } from '@floway-dev/protocols/rerank';
import { serializeDecisionRequest } from '@floway-dev/translate/decision';
import { serializeRerankRequest } from '@floway-dev/translate/rerank';
import {
  attachAnthropicBetaHeaderStage,
  createBuildHttpRequestStage,
  createDecodeOpenAIResponsesStage,
  createDecodeProtocolResponseStage,
  createManageOpenAIResponsesSessionBranch,
  createSendOpenAIResponsesWebSocketStage,
  joinBaseAndPath,
  OPERATION_RESPONSE,
  PROTOCOL_OPS,
  protocolOpSpaces,
  requireDecisionTarget,
  requireRerankTarget,
  sendHttpStage,
  toWebSocketUrl,
  UPSTREAM_ANTHROPIC_REQUEST,
  UPSTREAM_OPENAI_RESPONSES_REQUEST,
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
      sendHttpStage,
    ],
  }),

  openaiResponses: compose({
    name: `custom:${PROTOCOL_OPS.openaiResponses.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.openaiResponses],
    request: { ...UPSTREAM_OPENAI_RESPONSES_REQUEST, 'inbound.http.headers': required },
    response: OPERATION_RESPONSE,
    stages: [
      customFilterInboundHeadersStage,
      createManageOpenAIResponsesSessionBranch({
        name: `custom:${PROTOCOL_OPS.openaiResponses.slug}:manage-session`,
        resolveRetentionSeconds: ({ upstream, model }) =>
          model.options.openaiResponsesStore === 'force-false'
            ? 0
            : parseCustomConfigFromSnapshot(upstream).openaiResponsesRetentionSeconds,
        resolveScopeKey: ({ upstream }) => {
          const config = parseCustomConfigFromSnapshot(upstream);
          return JSON.stringify([
            joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/responses')),
            config.apiKey,
          ]);
        },
        resolveWebSocketEnabled: ({ upstream }) => parseCustomConfigFromSnapshot(upstream).openaiResponsesWebSocket,
      }).to({
        ws: compose({
          name: `custom:${PROTOCOL_OPS.openaiResponses.slug}:ws`,
          spaces: [upstreamSpace, protocolOpSpaces.openaiResponses],
          request: {
            ...UPSTREAM_OPENAI_RESPONSES_REQUEST,
            'outbound.http.headers': required,
            'outbound.ws.connectionKey': required,
          },
          response: OPERATION_RESPONSE,
          stages: [
            createSendOpenAIResponsesWebSocketStage({
              name: `custom:${PROTOCOL_OPS.openaiResponses.slug}:send-ws`,
              supportsGracefulInterrupt: true,
              build: ({ upstream, model, payload, headers }) => {
                const config = parseCustomConfigFromSnapshot(upstream);
                return {
                  url: toWebSocketUrl(joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/responses'))),
                  headers: applyCustomProtocolHeaders(config, 'bearer', headers, { bodyKind: 'none' }),
                  message: buildOpenAIResponsesWebSocketBody(payload, model.upstreamModelId),
                };
              },
            }),
          ],
        }),
        http: compose({
          name: `custom:${PROTOCOL_OPS.openaiResponses.slug}:http`,
          spaces: [upstreamSpace, protocolOpSpaces.openaiResponses],
          request: { ...UPSTREAM_OPENAI_RESPONSES_REQUEST, 'outbound.http.headers': required },
          response: OPERATION_RESPONSE,
          stages: [
            buildCustomHttpRequest('openaiResponses', ({ model, payload, headers, action }, config) => {
              const isCompact = action === 'compact';
              return {
                url: joinBaseAndPath(
                  config.baseUrl,
                  isCompact ? derivedPathFor(config, '/responses', '/compact') : pathOverrideFor(config, '/responses'),
                ),
                method: 'POST',
                headers: applyCustomProtocolHeaders(config, 'bearer', headers),
                body: {
                  kind: 'json',
                  value: isCompact
                    ? { ...toCompactPayloadShape(payload), model: model.upstreamModelId }
                    : { ...payload, stream: true, model: model.upstreamModelId },
                },
              };
            }),
            createDecodeOpenAIResponsesStage(),
            sendHttpStage,
          ],
        }),
      }),
    ],
  }),

  openaiResponsesInputTokens: compose({
    name: `custom:${PROTOCOL_OPS.openaiResponsesInputTokens.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.openaiResponsesInputTokens],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: OPERATION_RESPONSE,
    stages: [
      customFilterInboundHeadersStage,
      buildCustomHttpRequest('openaiResponsesInputTokens', ({ model, payload, headers }, config) => ({
        url: joinBaseAndPath(config.baseUrl, derivedPathFor(config, '/responses', '/input_tokens')),
        method: 'POST',
        headers: applyCustomProtocolHeaders(config, 'bearer', headers),
        body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
      })),
      createDecodeProtocolResponseStage('openaiResponsesInputTokens'),
      sendHttpStage,
    ],
  }),

  anthropicMessages: compose({
    name: `custom:${PROTOCOL_OPS.anthropicMessages.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.anthropicMessages],
    request: { ...UPSTREAM_ANTHROPIC_REQUEST, 'inbound.http.headers': required },
    response: OPERATION_RESPONSE,
    stages: [
      customAnthropicMessagesFilterInboundHeadersStage,
      attachAnthropicBetaHeaderStage,
      customClaudeCodeProfileStage(),
      buildCustomHttpRequest('anthropicMessages', ({ model, payload, headers }, config) => ({
        url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/messages')),
        method: 'POST',
        headers: applyCustomProtocolHeaders(config, 'x-api-key', headers),
        body: { kind: 'json', value: { ...payload, stream: true, model: model.upstreamModelId } },
      })),
      createDecodeProtocolResponseStage('anthropicMessages'),
      sendHttpStage,
    ],
  }),

  anthropicMessagesCountTokens: compose({
    name: `custom:${PROTOCOL_OPS.anthropicMessagesCountTokens.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.anthropicMessagesCountTokens],
    request: { ...UPSTREAM_ANTHROPIC_REQUEST, 'inbound.http.headers': required },
    response: OPERATION_RESPONSE,
    stages: [
      customAnthropicMessagesFilterInboundHeadersStage,
      attachAnthropicBetaHeaderStage,
      customClaudeCodeProfileStage(true),
      buildCustomHttpRequest('anthropicMessagesCountTokens', ({ model, payload, headers }, config) => ({
        url: joinBaseAndPath(config.baseUrl, derivedPathFor(config, '/messages', '/count_tokens')),
        method: 'POST',
        headers: applyCustomProtocolHeaders(config, 'x-api-key', headers),
        body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
      })),
      createDecodeProtocolResponseStage('anthropicMessagesCountTokens'),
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
        const request: GeminiCountTokensPayload<TextValue> = {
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
      sendHttpStage,
    ],
  }),

  openaiAudioSpeech: compose({
    name: `custom:${PROTOCOL_OPS.openaiAudioSpeech.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.openaiAudioSpeech],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: OPERATION_RESPONSE,
    stages: [
      customFilterInboundHeadersStage,
      buildCustomHttpRequest('openaiAudioSpeech', ({ model, payload, headers }, config) => ({
        url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/audio/speech')),
        method: 'POST',
        headers: applyCustomProtocolHeaders(config, 'bearer', headers),
        body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
      })),
      createDecodeProtocolResponseStage('openaiAudioSpeech'),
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
      sendHttpStage,
    ],
  }),

  rerank: compose({
    name: `custom:${PROTOCOL_OPS.rerank.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.rerank],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: OPERATION_RESPONSE,
    stages: [
      customFilterInboundHeadersStage,
      buildCustomHttpRequest('rerank', ({ model, payload, headers }, config) => {
        const rerankTarget = requireRerankTarget(model);
        const path = rerankTarget.path ?? DEFAULT_RERANK_PATHS[rerankTarget.protocol];
        return {
          url: joinBaseAndPath(config.baseUrl, path),
          method: 'POST',
          headers: applyCustomProtocolHeaders(config, 'bearer', headers),
          body: { kind: 'json', value: serializeRerankRequest(rerankTarget.protocol, model.upstreamModelId, payload) },
        };
      }),
      createDecodeProtocolResponseStage('rerank'),
      sendHttpStage,
    ],
  }),

  decision: compose({
    name: `custom:${PROTOCOL_OPS.decision.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.decision],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: OPERATION_RESPONSE,
    stages: [
      customFilterInboundHeadersStage,
      buildCustomHttpRequest('decision', ({ model, payload, headers }, config) => {
        const decisionTarget = requireDecisionTarget(model);
        const path = decisionTarget.path ?? DEFAULT_DECISION_PATHS[decisionTarget.protocol];
        return {
          url: joinBaseAndPath(config.baseUrl, path),
          method: 'POST',
          // The Gemini Decisions API takes its key in `x-goog-api-key`.
          // https://aistudio.google.com/docs/decisions-api#quickstart
          headers: applyCustomProtocolHeaders(config, decisionTarget.protocol === 'gemini-decisions' ? 'x-goog-api-key' : 'bearer', headers),
          body: { kind: 'json', value: serializeDecisionRequest(decisionTarget.protocol, model.upstreamModelId, payload) },
        };
      }),
      createDecodeProtocolResponseStage('decision'),
      sendHttpStage,
    ],
  }),
} satisfies UpstreamPipelineMap;
