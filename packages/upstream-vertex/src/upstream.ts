import { assertVertexUpstreamRecord, type VertexUpstreamConfig } from './config.ts';
import { parseVertexCredentials } from './credentials.ts';
import { VERTEX_DEFAULT_FLAGS } from './defaults.ts';
import { vertexAnthropicCountTokensUrl, vertexAnthropicMessagesUrl, vertexFetch, vertexGeminiUrl, vertexOpenAIChatCompletionsUrl } from './fetch.ts';
import { assertAnthropicPublisher, splitVertexModelId } from './model-id.ts';
import { parseAnthropicMessagesStream } from '@floway-dev/protocols/anthropic-messages';
import { kindForEndpoints } from '@floway-dev/protocols/common';
import { parseGeminiGenerateContentStream } from '@floway-dev/protocols/gemini-generate-content';
import { parseOpenAIChatCompletionsStream } from '@floway-dev/protocols/openai-chat-completions';
import { headersForAnthropicMessagesCall, jsonRequestBody, publicModelId, resolveEffectiveFlags, streamingUpstreamCall, type Upstream, type UpstreamCallOptions, type UpstreamInstance, type UpstreamModel, type UpstreamModelConfig, type UpstreamRecord } from '@floway-dev/upstream';

// The Messages wire version Vertex requires in the body, where the Claude API
// takes a header.
// https://platform.claude.com/docs/en/build-with-claude/claude-models-on-google-cloud/google-managed#making-requests
const VERTEX_ANTHROPIC_VERSION = 'vertex-2023-10-16';

const upstreamModelIdOf = (model: UpstreamModel): string => (model.upstreamData as { upstreamModelId: string }).upstreamModelId;

// The OpenAI-compatible endpoint names a model `publisher/model`; a bare id
// is a Gemini model, Google's own publisher.
// https://docs.cloud.google.com/vertex-ai/generative-ai/docs/migrate/openai/auth-and-credentials
const openAIModelField = (upstreamModelId: string): string =>
  splitVertexModelId(upstreamModelId).publisher === undefined ? `google/${upstreamModelId}` : upstreamModelId;

const anthropicModelOf = (upstreamModelId: string): string => {
  assertAnthropicPublisher(upstreamModelId);
  return splitVertexModelId(upstreamModelId).model;
};

export const projectVertexModels = (
  record: UpstreamRecord,
  manualModels: readonly UpstreamModelConfig[],
): UpstreamModel[] => {
  const vertex = assertVertexUpstreamRecord(record);
  return manualModels.map(model => {
    const endpoints = model.endpoints;
    const kind = kindForEndpoints(endpoints);
    return {
      id: publicModelId(model),
      upstreamModelId: model.upstreamModelId,
      limits: { ...(model.limits ?? {}) },
      ...(model.display_name !== undefined ? { display_name: model.display_name } : {}),
      ...(model.pricing ? { pricing: model.pricing } : {}),
      ...(kind === 'chat' && model.chat ? { chat: model.chat } : {}),
      kind,
      endpoints,
      upstreamData: { upstreamModelId: model.upstreamModelId },
      enabledFlags: resolveEffectiveFlags([VERTEX_DEFAULT_FLAGS, vertex.flagOverrides, model.flagOverrides]),
      opaqueBlobCompatibilityScope: model.opaqueBlobCompatibilityScope ?? { bindToUpstream: true },
    };
  });
};

const unsupported = (operation: string) => () => Promise.reject(new Error(`Vertex AI upstream does not support ${operation}`));

export const createVertexUpstream = (record: UpstreamRecord): Upstream => {
  const vertex = assertVertexUpstreamRecord(record);
  const config: VertexUpstreamConfig = vertex.config;
  const credentials = parseVertexCredentials(config.credentials);

  const post = (url: string, body: object, signal: AbortSignal | undefined, headers: readonly (readonly [string, string])[], opts: UpstreamCallOptions) =>
    vertexFetch(vertex.id, config, credentials, url, { method: 'POST', body: jsonRequestBody(body), signal }, { extraHeaders: headers, fetcher: opts.fetcher, repo: opts.repo, wrapUpstreamCall: opts.wrapUpstreamCall });

  const instance: UpstreamInstance = {
    runScheduledTask: async () => {},
    getModels: ({ manualModels = [] }) => Promise.resolve(projectVertexModels(vertex, manualModels)),
    callOpenAIChatCompletions: (model, body, signal, opts) => {
      const upstreamModelId = upstreamModelIdOf(model);
      return streamingUpstreamCall(
        post(vertexOpenAIChatCompletionsUrl(config), { ...body, stream: true, model: openAIModelField(upstreamModelId) }, signal, [...opts.headers], opts),
        parseOpenAIChatCompletionsStream,
        upstreamModelId,
        signal,
      );
    },
    callAnthropicMessages: async (model, body, signal, opts) => {
      const upstreamModelId = upstreamModelIdOf(model);
      const { model: _model, ...wireBody } = body as Record<string, unknown>;
      return await streamingUpstreamCall(
        post(
          vertexAnthropicMessagesUrl(config, anthropicModelOf(upstreamModelId), true),
          { ...wireBody, anthropic_version: VERTEX_ANTHROPIC_VERSION, stream: true },
          signal,
          headersForAnthropicMessagesCall([...opts.headers], opts.anthropicBeta),
          opts,
        ),
        parseAnthropicMessagesStream,
        upstreamModelId,
        signal,
      );
    },
    callAnthropicMessagesCountTokens: async (model, body, signal, opts) => {
      const upstreamModelId = upstreamModelIdOf(model);
      const response = await post(
        vertexAnthropicCountTokensUrl(config),
        { ...body, anthropic_version: VERTEX_ANTHROPIC_VERSION, model: anthropicModelOf(upstreamModelId) },
        signal,
        headersForAnthropicMessagesCall([...opts.headers], opts.anthropicBeta),
        opts,
      );
      return { http: response, modelKey: upstreamModelId };
    },
    callGeminiGenerateContent: (model, body, signal, opts) => {
      const upstreamModelId = upstreamModelIdOf(model);
      return streamingUpstreamCall(
        post(vertexGeminiUrl(config, upstreamModelId, 'streamGenerateContent'), body, signal, [...opts.headers], opts),
        parseGeminiGenerateContentStream,
        upstreamModelId,
        signal,
      );
    },
    callGeminiGenerateContentCountTokens: async (model, body, signal, opts) => {
      const upstreamModelId = upstreamModelIdOf(model);
      // Vertex countTokens takes the counted fields at its top level and
      // rejects the rest of a generate request, unlike the Gemini API's
      // `generateContentRequest` envelope.
      // https://docs.cloud.google.com/vertex-ai/docs/reference/rest/v1/projects.locations.publishers.models/countTokens
      const request = {
        contents: body.contents,
        ...(body.systemInstruction !== undefined ? { systemInstruction: body.systemInstruction } : {}),
        ...(body.tools !== undefined ? { tools: body.tools } : {}),
        ...(body.generationConfig !== undefined ? { generationConfig: body.generationConfig } : {}),
      };
      const response = await post(vertexGeminiUrl(config, upstreamModelId, 'countTokens'), request, signal, [...opts.headers], opts);
      return { http: response, modelKey: upstreamModelId };
    },
    callAlphaSearch: unsupported('callAlphaSearch'),
    callOpenAICompletions: unsupported('callOpenAICompletions'),
    callOpenAIResponses: unsupported('callOpenAIResponses'),
    callOpenAIEmbeddings: unsupported('callOpenAIEmbeddings'),
    callOpenAIImagesGenerations: unsupported('callOpenAIImagesGenerations'),
    callOpenAIImagesEdits: unsupported('callOpenAIImagesEdits'),
    callOpenAIAudioTranscriptions: unsupported('callOpenAIAudioTranscriptions'),
    callRerank: unsupported('callRerank'),
    callDecision: unsupported('callDecision'),
  };

  return {
    upstreamId: vertex.id,
    kind: 'vertex',
    name: vertex.name,
    inboundHeaderAllowlist: [],
    instance,
  };
};
