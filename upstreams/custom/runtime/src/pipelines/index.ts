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
import { compose, required, type Space, type SpaceStep } from '@floway-dev/pipeline';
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
  type UpstreamPipeline,
  type UpstreamPipelineMap,
  type UpstreamServices,
} from '@floway-dev/upstream';

type ErasedOpSpace = Space<
  { payload: unknown; anthropicBeta: readonly string[] },
  { response: unknown }
>;

type AnyOpStep = SpaceStep<
  { payload: unknown; anthropicBeta: readonly string[] },
  { response: unknown },
  UpstreamServices
>;

const opStep = (step: unknown): AnyOpStep => step as AnyOpStep;

const buildCustomHttpRequest = <Op extends ProtocolOp>(
  op: Op,
  build: (input: BuildHttpRequestInput<Op>, config: CustomUpstreamConfig) => OutboundHttpRequest,
) =>
  createBuildHttpRequestStage(op, {
    name: `custom:${PROTOCOL_OPS[op].slug}:build-http-request`,
    build: input => build(input, parseCustomConfigFromSnapshot(input.upstream)),
  });

type CustomStandardOp = Exclude<
  ProtocolOp,
  | 'openaiResponses'
  | 'anthropicMessages'
  | 'anthropicMessagesCountTokens'
  | 'geminiGenerateContent'
  | 'geminiGenerateContentCountTokens'
>;

const composeCustomStandardPipeline = <Op extends CustomStandardOp>(
  op: Op,
  build: (input: BuildHttpRequestInput<Op>, config: CustomUpstreamConfig) => OutboundHttpRequest,
): UpstreamPipeline<Op> =>
  compose({
    name: `custom:${PROTOCOL_OPS[op].slug}`,
    spaces: [upstreamSpace, protocolOpSpaces[op] as unknown as ErasedOpSpace],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: OPERATION_RESPONSE,
    stages: [
      customFilterInboundHeadersStage,
      opStep(buildCustomHttpRequest(op, build)),
      opStep(createDecodeProtocolResponseStage(op)),
      sendHttpStage,
    ],
  }) as unknown as UpstreamPipeline<Op>;

const composeCustomAnthropicPipeline = <Op extends 'anthropicMessages' | 'anthropicMessagesCountTokens'>(
  op: Op,
  countTokens: boolean,
  resolvePath: (config: CustomUpstreamConfig) => string,
): UpstreamPipeline<Op> =>
  compose({
    name: `custom:${PROTOCOL_OPS[op].slug}`,
    spaces: [upstreamSpace, protocolOpSpaces[op] as unknown as ErasedOpSpace],
    request: { ...UPSTREAM_ANTHROPIC_REQUEST, 'inbound.http.headers': required },
    response: OPERATION_RESPONSE,
    stages: [
      customAnthropicMessagesFilterInboundHeadersStage,
      attachAnthropicBetaHeaderStage,
      opStep(customClaudeCodeProfileStage(countTokens)),
      opStep(buildCustomHttpRequest(op, ({ model, payload, headers }, config) => ({
        url: joinBaseAndPath(config.baseUrl, resolvePath(config)),
        method: 'POST',
        headers: applyCustomProtocolHeaders(config, 'x-api-key', headers),
        body: {
          kind: 'json',
          value: { ...payload, ...(countTokens ? {} : { stream: true }), model: model.upstreamModelId },
        },
      }))),
      opStep(createDecodeProtocolResponseStage(op)),
      sendHttpStage,
    ],
  }) as unknown as UpstreamPipeline<Op>;

const composeCustomGeminiPipeline = <Op extends 'geminiGenerateContent' | 'geminiGenerateContentCountTokens'>(
  op: Op,
  build: (input: BuildHttpRequestInput<Op>, config: CustomUpstreamConfig) => OutboundHttpRequest,
): UpstreamPipeline<Op> =>
  compose({
    name: `custom:${PROTOCOL_OPS[op].slug}`,
    spaces: [upstreamSpace, protocolOpSpaces[op] as unknown as ErasedOpSpace],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: OPERATION_RESPONSE,
    stages: [
      customFilterInboundHeadersStage,
      customNormalizeGeminiModelStage,
      opStep(buildCustomHttpRequest(op, build)),
      opStep(createDecodeProtocolResponseStage(op)),
      sendHttpStage,
    ],
  }) as unknown as UpstreamPipeline<Op>;

export const customPipelines = {
  alphaSearch: composeCustomStandardPipeline('alphaSearch', ({ model, payload, headers }, config) => ({
    url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/alpha/search')),
    method: 'POST',
    headers: applyCustomProtocolHeaders(config, 'bearer', headers),
    body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
  })),

  openaiCompletions: composeCustomStandardPipeline('openaiCompletions', ({ model, payload, headers }, config) => ({
    url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/completions')),
    method: 'POST',
    headers: applyCustomProtocolHeaders(config, 'bearer', headers),
    body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
  })),

  openaiChatCompletions: composeCustomStandardPipeline('openaiChatCompletions', ({ model, payload, headers }, config) => ({
    url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/chat/completions')),
    method: 'POST',
    headers: applyCustomProtocolHeaders(config, 'bearer', headers),
    body: { kind: 'json', value: { ...payload, stream: true, model: model.upstreamModelId } },
  })),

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

  openaiResponsesInputTokens: composeCustomStandardPipeline('openaiResponsesInputTokens', ({ model, payload, headers }, config) => ({
    url: joinBaseAndPath(config.baseUrl, derivedPathFor(config, '/responses', '/input_tokens')),
    method: 'POST',
    headers: applyCustomProtocolHeaders(config, 'bearer', headers),
    body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
  })),

  anthropicMessages: composeCustomAnthropicPipeline('anthropicMessages', false, config => pathOverrideFor(config, '/messages')),

  anthropicMessagesCountTokens: composeCustomAnthropicPipeline(
    'anthropicMessagesCountTokens',
    true,
    config => derivedPathFor(config, '/messages', '/count_tokens'),
  ),

  geminiGenerateContent: composeCustomGeminiPipeline('geminiGenerateContent', ({ model, payload, headers }, config) => ({
    url: joinBaseAndPath(
      config.baseUrl,
      geminiGenerateContentPath(config, model.upstreamModelId, 'streamGenerateContent'),
    ),
    method: 'POST',
    headers: applyCustomProtocolHeaders(config, 'x-goog-api-key', headers),
    body: { kind: 'json', value: payload },
  })),

  geminiGenerateContentCountTokens: composeCustomGeminiPipeline('geminiGenerateContentCountTokens', ({ model, payload, headers }, config) => {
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

  openaiEmbeddings: composeCustomStandardPipeline('openaiEmbeddings', ({ model, payload, headers }, config) => ({
    url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/embeddings')),
    method: 'POST',
    headers: applyCustomProtocolHeaders(config, 'bearer', headers),
    body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
  })),

  openaiImagesGenerations: composeCustomStandardPipeline('openaiImagesGenerations', ({ model, payload, headers }, config) => ({
    url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/images/generations')),
    method: 'POST',
    headers: applyCustomProtocolHeaders(config, 'bearer', headers),
    body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
  })),

  openaiImagesEdits: composeCustomStandardPipeline('openaiImagesEdits', ({ model, payload, headers }, config) => {
    const body = serializeOpenAIImagesEditsRequest(payload, model.upstreamModelId);
    return {
      url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/images/edits')),
      method: 'POST',
      headers: applyCustomProtocolHeaders(config, 'bearer', headers, { bodyKind: body.kind }),
      body,
    };
  }),

  openaiAudioSpeech: composeCustomStandardPipeline('openaiAudioSpeech', ({ model, payload, headers }, config) => ({
    url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/audio/speech')),
    method: 'POST',
    headers: applyCustomProtocolHeaders(config, 'bearer', headers),
    body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
  })),

  openaiAudioTranscriptions: composeCustomStandardPipeline('openaiAudioTranscriptions', ({ model, payload, headers }, config) => {
    const body = serializeModelFieldOpenAIAudioTranscriptionRequest(payload, model.upstreamModelId);
    return {
      url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/audio/transcriptions')),
      method: 'POST',
      headers: applyCustomProtocolHeaders(config, 'bearer', headers, { bodyKind: body.kind }),
      body,
    };
  }),

  rerank: composeCustomStandardPipeline('rerank', ({ model, payload, headers }, config) => {
    const rerankTarget = requireRerankTarget(model);
    const path = rerankTarget.path ?? DEFAULT_RERANK_PATHS[rerankTarget.protocol];
    return {
      url: joinBaseAndPath(config.baseUrl, path),
      method: 'POST',
      headers: applyCustomProtocolHeaders(config, 'bearer', headers),
      body: { kind: 'json', value: serializeRerankRequest(rerankTarget.protocol, model.upstreamModelId, payload) },
    };
  }),

  decision: composeCustomStandardPipeline('decision', ({ model, payload, headers }, config) => {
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
} satisfies UpstreamPipelineMap;
