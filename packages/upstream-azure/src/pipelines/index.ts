import { assertAzureUpstreamRecord, type AzureUpstreamConfig } from '../config.ts';
import { azureAnthropicUrl, azureAudioTranscriptionUrl, azureDecisionUrl, azureOpenAiV1Url } from '../endpoint.ts';
import {
  fillEmptyNamespaceDescriptionsCompactStage,
  fillEmptyNamespaceDescriptionsStage,
} from './common/stages/fill-empty-namespace-descriptions.ts';
import type { HttpHeaders } from '@floway-dev/http';
import { secret } from '@floway-dev/pipeline';
import { DEFAULT_DECISION_PATHS, serializeDecisionRequest } from '@floway-dev/protocols/decision';
import { toCompactPayloadShape } from '@floway-dev/protocols/openai-responses';
import {
  composeUpstreamPipeline,
  createHeaderFilterStage,
  createUpstreamDialStage,
  defaultParseResponseConfig,
  encodeJsonBody,
  headersForAnthropicMessagesCall,
  httpTerminal,
  serializeModelPathOpenAIAudioTranscriptionBody,
  serializeOpenAIImagesEditsBody,
  upstreamEntrySlots,
  upstreamExitSlots,
  upstreamOperationFacts,
  type UpstreamPipelines,
} from '@floway-dev/upstream';

// https://docs.anthropic.com/en/api/versioning
const ANTHROPIC_VERSION = '2023-06-01';

export const azureOpenAiHeaders = (config: AzureUpstreamConfig, contentType: string): HttpHeaders => [
  ['api-key', secret(config.apiKey)],
  ['Content-Type', contentType],
];

export const azureAnthropicHeaders = (
  config: AzureUpstreamConfig,
  anthropicBeta: readonly string[],
  contentType: string,
): HttpHeaders => headersForAnthropicMessagesCall(
  [
    ['x-api-key', secret(config.apiKey)],
    ['anthropic-version', ANTHROPIC_VERSION],
    ['Content-Type', contentType],
  ],
  anthropicBeta,
);

export const azurePipelines: UpstreamPipelines = {
  openaiChatCompletions: composeUpstreamPipeline({
    name: 'azure:openaiChatCompletions',
    op: 'openaiChatCompletions',
    allowlist: [],
    prepare: ({ upstream, model, payload }) => {
      const { config } = assertAzureUpstreamRecord(upstream);
      return {
        ok: true,
        value: {
          url: azureOpenAiV1Url(config, '/chat/completions'),
          headers: azureOpenAiHeaders(config, 'application/json'),
          body: encodeJsonBody({ ...payload, stream: true, model: model.upstreamModelId }),
        },
      };
    },
  }),

  openaiResponses: upstreamOperationFacts<'openaiResponses'>().compose('azure:openaiResponses', {
    entry: upstreamEntrySlots<'openaiResponses'>(),
    exit: upstreamExitSlots<'openaiResponses'>(),
    stages: [
      createHeaderFilterStage([], 'azure:openaiResponses:headers'),
      fillEmptyNamespaceDescriptionsStage,
      createUpstreamDialStage<'openaiResponses'>({
        name: 'azure:openaiResponses:dial',
        prepare: ({ upstream, model, payload }) => {
          const { config } = assertAzureUpstreamRecord(upstream);
          return {
            ok: true,
            value: {
              url: azureOpenAiV1Url(config, '/responses'),
              headers: azureOpenAiHeaders(config, 'application/json'),
              body: encodeJsonBody({ ...payload, stream: true, model: model.upstreamModelId }),
            },
          };
        },
        parse: defaultParseResponseConfig('openaiResponses'),
      }),
    ],
    ending: httpTerminal,
  }),

  openaiResponsesCompact: upstreamOperationFacts<'openaiResponsesCompact'>().compose('azure:openaiResponsesCompact', {
    entry: upstreamEntrySlots<'openaiResponsesCompact'>(),
    exit: upstreamExitSlots<'openaiResponsesCompact'>(),
    stages: [
      createHeaderFilterStage([], 'azure:openaiResponsesCompact:headers'),
      fillEmptyNamespaceDescriptionsCompactStage,
      createUpstreamDialStage<'openaiResponsesCompact'>({
        name: 'azure:openaiResponsesCompact:dial',
        prepare: ({ upstream, model, payload }) => {
          const { config } = assertAzureUpstreamRecord(upstream);
          return {
            ok: true,
            value: {
              url: azureOpenAiV1Url(config, '/responses/compact'),
              headers: azureOpenAiHeaders(config, 'application/json'),
              body: encodeJsonBody({ ...toCompactPayloadShape(payload), model: model.upstreamModelId }),
            },
          };
        },
        parse: defaultParseResponseConfig('openaiResponsesCompact'),
      }),
    ],
    ending: httpTerminal,
  }),

  anthropicMessages: composeUpstreamPipeline({
    name: 'azure:anthropicMessages',
    op: 'anthropicMessages',
    allowlist: [],
    prepare: ({ upstream, model, payload }) => {
      const { config } = assertAzureUpstreamRecord(upstream);
      return {
        ok: true,
        value: {
          url: azureAnthropicUrl(config, '/v1/messages'),
          headers: azureAnthropicHeaders(config, payload.anthropicBeta, 'application/json'),
          body: encodeJsonBody({ ...payload.body, stream: true, model: model.upstreamModelId }),
        },
      };
    },
  }),

  anthropicMessagesCountTokens: composeUpstreamPipeline({
    name: 'azure:anthropicMessagesCountTokens',
    op: 'anthropicMessagesCountTokens',
    allowlist: [],
    prepare: ({ upstream, model, payload }) => {
      const { config } = assertAzureUpstreamRecord(upstream);
      return {
        ok: true,
        value: {
          url: azureAnthropicUrl(config, '/v1/messages/count_tokens'),
          headers: azureAnthropicHeaders(config, payload.anthropicBeta, 'application/json'),
          body: encodeJsonBody({ ...payload.body, model: model.upstreamModelId }),
        },
      };
    },
  }),

  openaiCompletions: composeUpstreamPipeline({
    name: 'azure:openaiCompletions',
    op: 'openaiCompletions',
    allowlist: [],
    prepare: ({ upstream, model, payload }) => {
      const { config } = assertAzureUpstreamRecord(upstream);
      return {
        ok: true,
        value: {
          url: azureOpenAiV1Url(config, '/completions'),
          headers: azureOpenAiHeaders(config, 'application/json'),
          body: encodeJsonBody({ ...payload, model: model.upstreamModelId }),
        },
      };
    },
  }),

  openaiEmbeddings: composeUpstreamPipeline({
    name: 'azure:openaiEmbeddings',
    op: 'openaiEmbeddings',
    allowlist: [],
    prepare: ({ upstream, model, payload }) => {
      const { config } = assertAzureUpstreamRecord(upstream);
      return {
        ok: true,
        value: {
          url: azureOpenAiV1Url(config, '/embeddings'),
          headers: azureOpenAiHeaders(config, 'application/json'),
          body: encodeJsonBody({ ...payload, model: model.upstreamModelId }),
        },
      };
    },
  }),

  // gpt-image-2 (released 2026-04-21) and the gpt-image-1 family are exposed
  // only under Azure's preview lifecycle today. We will drop the query suffix
  // once Azure promotes the image endpoints to the GA default.
  openaiImagesGenerations: composeUpstreamPipeline({
    name: 'azure:openaiImagesGenerations',
    op: 'openaiImagesGenerations',
    allowlist: [],
    prepare: ({ upstream, model, payload }) => {
      const { config } = assertAzureUpstreamRecord(upstream);
      return {
        ok: true,
        value: {
          url: azureOpenAiV1Url(config, '/images/generations', 'api-version=preview'),
          headers: azureOpenAiHeaders(config, 'application/json'),
          body: encodeJsonBody({ ...payload, model: model.upstreamModelId }),
        },
      };
    },
  }),

  openaiImagesEdits: composeUpstreamPipeline({
    name: 'azure:openaiImagesEdits',
    op: 'openaiImagesEdits',
    allowlist: [],
    prepare: ({ upstream, model, payload }) => {
      const { config } = assertAzureUpstreamRecord(upstream);
      const encoded = serializeOpenAIImagesEditsBody(payload, model.upstreamModelId);
      return {
        ok: true,
        value: {
          url: azureOpenAiV1Url(config, '/images/edits', 'api-version=preview'),
          headers: azureOpenAiHeaders(config, encoded.contentType),
          body: encoded.body,
        },
      };
    },
  }),

  openaiAudioTranscriptions: composeUpstreamPipeline({
    name: 'azure:openaiAudioTranscriptions',
    op: 'openaiAudioTranscriptions',
    allowlist: [],
    prepare: ({ upstream, model, payload }) => {
      const { config } = assertAzureUpstreamRecord(upstream);
      const encoded = serializeModelPathOpenAIAudioTranscriptionBody(payload);
      return {
        ok: true,
        value: {
          url: azureAudioTranscriptionUrl(config, model.upstreamModelId),
          headers: azureOpenAiHeaders(config, encoded.contentType),
          body: encoded.body,
        },
      };
    },
  }),

  decision: composeUpstreamPipeline({
    name: 'azure:decision',
    op: 'decision',
    allowlist: [],
    prepare: ({ upstream, model, payload }) => {
      const { config } = assertAzureUpstreamRecord(upstream);
      const target = model.decisionTarget;
      if (target === undefined) throw new Error(`Decision model ${model.id} has no outbound target`);
      const body = serializeDecisionRequest(target.protocol, model.upstreamModelId, payload);
      return {
        ok: true,
        value: {
          url: azureDecisionUrl(config, target.path ?? DEFAULT_DECISION_PATHS[target.protocol]),
          headers: azureOpenAiHeaders(config, 'application/json'),
          body: encodeJsonBody(body),
        },
      };
    },
  }),
};
