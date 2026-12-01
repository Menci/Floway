import { assertCustomUpstreamRecord, type CustomUpstreamConfig } from './config.ts';
import { CUSTOM_DEFAULT_FLAGS } from './defaults.ts';
import { fetchCustomModels, type CustomModelsResponse, type CustomRawModel } from './fetch-models.ts';
import { customFetchAlphaSearch, customFetchOpenAIAudioTranscriptions, customFetchOpenAIChatCompletions, customFetchOpenAICompletions, customFetchDecision, customFetchOpenAIEmbeddings, customFetchOpenAIImagesEdits, customFetchOpenAIImagesGenerations, customFetchAnthropicMessages, customFetchAnthropicMessagesCountTokens, customFetchGeminiGenerateContent, customFetchGeminiGenerateContentCountTokens, customFetchRerank, customFetchOpenAIResponses, customFetchOpenAIResponsesCompact } from './fetch.ts';
import { inferEndpointsFromModelId } from './infer-endpoints.ts';
import { parseAnthropicMessagesStream } from '@floway-dev/protocols/anthropic-messages';
import { type ModelEndpoints, kindForEndpoints } from '@floway-dev/protocols/common';
import { DEFAULT_DECISION_PATHS, serializeDecisionRequest, type CanonicalDecisionRequest } from '@floway-dev/protocols/decision';
import { parseGeminiGenerateContentStream, type GeminiCountTokensPayload } from '@floway-dev/protocols/gemini-generate-content';
import { parseOpenAIChatCompletionsStream } from '@floway-dev/protocols/openai-chat-completions';
import { parseOpenAIResponsesStream, type OpenAIResponsesCompactionResultEx, toCompactPayloadShape } from '@floway-dev/protocols/openai-responses';
import { DEFAULT_RERANK_PATHS, serializeRerankRequest } from '@floway-dev/protocols/rerank';
import { headersForAnthropicMessagesCall, jsonRequestBody, serializeModelFieldOpenAIAudioTranscriptionRequest, serializeOpenAIImagesEditsRequest, publicModelId, resolveEffectiveFlags, streamingUpstreamCall, type FetchInit, type FlagId, type FlagOverrides, type HttpHeaderLines, type InboundHeaderMatcher, type UpstreamInstance, type Upstream, type UpstreamCallResult, type UpstreamModel, type UpstreamStreamParser, type UpstreamCallOptions, type UpstreamFetchOptions, type UpstreamModelConfig, type UpstreamRecord } from '@floway-dev/upstream';
import { CLAUDE_CODE_INBOUND_HEADER_ALLOWLIST, CLIENT_PROFILE_DEFAULT_FLAGS, isClaudeCodeShapedRequest, pickClaudeCodeHeaders, runWithClaudeCodeAnthropicMessagesProfile } from '@floway-dev/upstream/client-profiles';

const rawModelIdOf = (model: UpstreamModel): string => model.upstreamData as string;

const customRawToUpstreamModel = (model: CustomRawModel): Omit<UpstreamModel, 'kind' | 'endpoints' | 'upstreamData' | 'enabledFlags'> => {
  const partial: Omit<UpstreamModel, 'kind' | 'endpoints' | 'upstreamData' | 'enabledFlags'> = {
    id: model.id,
    upstreamModelId: model.id,
    limits: model.limits ? { ...model.limits } : {},
    opaqueBlobCompatibilityScope: model.opaqueBlobCompatibilityScope ?? { bindToUpstream: true },
  };
  if (model.owned_by !== undefined) partial.owned_by = model.owned_by;
  // OpenAI carries unix `created`; Anthropic carries ISO `created_at`; our
  // own /models carries both. Prefer the unix integer when both are present,
  // otherwise derive it from the ISO string. We never store created_at on
  // UpstreamModel — the public catalog rederives it from `created` so the
  // internal shape stays single-source.
  if (model.created !== undefined) {
    partial.created = model.created;
  } else if (model.created_at !== undefined) {
    const ms = Date.parse(model.created_at);
    if (!Number.isNaN(ms)) partial.created = Math.floor(ms / 1000);
  }
  const display = model.display_name ?? model.name;
  if (display !== undefined) partial.display_name = display;
  if (model.pricing) partial.pricing = model.pricing;
  return partial;
};

// A published embedding/image/transcription kind maps directly to its endpoint;
// chat takes the upstream default. Rerank rows are removed before this helper
// because a kind alone cannot select their target wire. Unknown kinds use the
// id heuristic, then fall back to the configured endpoints.
const autoModelEndpoints = (model: CustomRawModel, configured: ModelEndpoints): ModelEndpoints => {
  if (model.kind === 'embedding') return { openaiEmbeddings: {} };
  if (model.kind === 'image') return { openaiImagesGenerations: {}, openaiImagesEdits: {} };
  if (model.kind === 'transcription') return { openaiAudioTranscriptions: {} };
  if (model.kind === 'chat') return configured;
  return inferEndpointsFromModelId(model.id) ?? configured;
};

const finalizeCustomModels = (
  response: CustomModelsResponse,
  configuredEndpoints: ModelEndpoints,
  enabledFlags: ReadonlySet<FlagId>,
): UpstreamModel[] => {
  const models: UpstreamModel[] = [];
  for (const rawModel of response.data) {
    if (!rawModel.id) continue;
    // A catalog kind alone cannot choose between the six incompatible rerank
    // wires. The auto row remains visible in the dashboard's fetch result, but
    // only a manual row with rerankTarget enters the routable provider catalog.
    if (rawModel.kind === 'rerank' || rawModel.kind === 'decision') continue;
    const endpoints = autoModelEndpoints(rawModel, configuredEndpoints);
    const kind = kindForEndpoints(endpoints);
    models.push({
      ...customRawToUpstreamModel(rawModel),
      kind,
      endpoints,
      upstreamData: rawModel.id,
      enabledFlags,
      ...(kind === 'chat' && rawModel.chat ? { chat: rawModel.chat } : {}),
    });
  }
  return models;
};

const customProfileFlags = (config: CustomUpstreamConfig): FlagOverrides | undefined =>
  config.clientProfile ? CLIENT_PROFILE_DEFAULT_FLAGS[config.clientProfile] : undefined;

export const projectCustomManualModels = (
  record: UpstreamRecord,
  manualModels: readonly UpstreamModelConfig[],
): UpstreamModel[] => {
  const { config } = assertCustomUpstreamRecord(record);
  const profileFlags = customProfileFlags(config);
  return manualModels.map(model => {
    const enabledFlags = resolveEffectiveFlags([CUSTOM_DEFAULT_FLAGS, profileFlags, record.flagOverrides, model.flagOverrides]);
    const endpoints = model.endpoints;
    const kind = kindForEndpoints(endpoints);
    const internal: UpstreamModel = {
      id: publicModelId(model),
      upstreamModelId: model.upstreamModelId,
      limits: { ...(model.limits ?? {}) },
      kind,
      endpoints,
      upstreamData: model.upstreamModelId,
      enabledFlags,
      opaqueBlobCompatibilityScope: model.opaqueBlobCompatibilityScope ?? { bindToUpstream: true },
      ...(model.rerankTarget ? { rerankTarget: model.rerankTarget } : {}),
      ...(model.decisionTarget ? { decisionTarget: model.decisionTarget } : {}),
    };
    if (model.display_name !== undefined) internal.display_name = model.display_name;
    if (model.pricing) internal.pricing = model.pricing;
    if (kind === 'chat' && model.chat) internal.chat = model.chat;
    return internal;
  });
};

export const projectCustomModels = (
  record: UpstreamRecord,
  manualModels: readonly UpstreamModelConfig[],
  response?: CustomModelsResponse,
): UpstreamModel[] => {
  const { config } = assertCustomUpstreamRecord(record);
  const configuredEndpoints = config.endpoints;
  // Only the upstream layer applies to auto models (no per-model override
  // layer). Manual models layer their own flag overrides on top.
  const upstreamFlags = resolveEffectiveFlags([CUSTOM_DEFAULT_FLAGS, customProfileFlags(config), record.flagOverrides]);
  const effectiveManualModels = projectCustomManualModels(record, manualModels);

  if (!config.modelsFetch.enabled || response === undefined) {
    return effectiveManualModels;
  }

  const overriddenIds = new Set(manualModels.map(m => m.upstreamModelId));
  // Drop any auto-fetched model whose id is pinned by a manual override so
  // the manual copy is the only one emitted for that id.
  const filtered: CustomModelsResponse = { data: response.data.filter(raw => !overriddenIds.has(raw.id)) };
  return [...effectiveManualModels, ...finalizeCustomModels(filtered, configuredEndpoints, upstreamFlags)];
};

const CLAUDE_CODE_BILLING_BETA = 'claude-code-20250219';

const claudeCodeReshapedHeaders = (
  rawModelId: string,
  model: UpstreamModel,
  anthropicBeta: readonly string[],
  opts: { readonly stripHelperMethod?: boolean } = {},
): HttpHeaderLines => {
  const stripBilling = model.enabledFlags.has('strip-billing-attribution');
  const lines: [string, string][] = [];
  for (const [name, value] of Object.entries(pickClaudeCodeHeaders(rawModelId))) {
    const lower = name.toLowerCase();
    if (opts.stripHelperMethod && lower === 'x-stainless-helper-method') continue;
    if (lower === 'anthropic-beta') {
      const seen = new Set<string>();
      const merged: string[] = [];
      for (const token of [...value.split(','), ...anthropicBeta]) {
        const trimmed = token.trim();
        if (trimmed.length === 0) continue;
        if (stripBilling && trimmed === CLAUDE_CODE_BILLING_BETA) continue;
        if (seen.has(trimmed)) continue;
        seen.add(trimmed);
        merged.push(trimmed);
      }
      if (merged.length > 0) lines.push([name, merged.join(',')]);
      continue;
    }
    lines.push([name, value]);
  }
  return lines;
};

export const createCustomUpstream = (record: UpstreamRecord): Upstream => {
  const { config } = assertCustomUpstreamRecord(record);

  // Each name is resolved as a whole: the admitted client values are dropped
  // and its rules rebuild the name's value list in rule order, so a
  // passthrough rule reinstates what the client sent and every configured
  // rule contributes its own value beside it.
  const valuesByKey = config.ingressHeadersRules.reduce<Map<string, (string | null)[]>>((byKey, rule) => {
    const values = byKey.get(rule.key);
    if (values) values.push(rule.value);
    else byKey.set(rule.key, [rule.value]);
    return byKey;
  }, new Map());

  const applyIngressHeaderRules = (
    baseLines: readonly (readonly [string, string])[],
    admittedHeaders: Headers,
  ): HttpHeaderLines => {
    const resolved: [string, string][] = [];
    for (const [name, value] of baseLines) {
      if (!valuesByKey.has(name.toLowerCase())) resolved.push([name, value]);
    }
    for (const [key, values] of valuesByKey) {
      const admitted = admittedHeaders.get(key);
      for (const value of values) {
        if (value !== null) resolved.push([key, value]);
        else if (admitted !== null) resolved.push([key, admitted]);
      }
    }
    return resolved;
  };

  // When a client profile widens `inboundHeaderAllowlist`, non-Messages calls
  // must not inherit headers admitted solely for profile passthrough; they
  // receive only headers governed by `ingressHeadersRules`.
  const headersForCall = (headers: Headers): HttpHeaderLines =>
    applyIngressHeaderRules(config.clientProfile !== undefined ? [] : [...headers], headers);
  const call = (
    transport: (config: CustomUpstreamConfig, init: FetchInit, options: UpstreamFetchOptions) => Promise<Response>,
    model: UpstreamModel,
    body: Record<string, unknown>,
    signal: AbortSignal | undefined,
    headers: HttpHeaderLines,
    opts: UpstreamCallOptions,
  ): Promise<UpstreamCallResult> => {
    const rawModelId = rawModelIdOf(model);
    return transport(config, { method: 'POST', body: jsonRequestBody({ ...body, model: rawModelId }), signal }, { extraHeaders: headers, fetcher: opts.fetcher, wrapUpstreamCall: opts.wrapUpstreamCall })
      .then(response => ({
        http: response,
        modelKey: rawModelId,
      }));
  };

  const callStreaming = <TEvent>(
    transport: (config: CustomUpstreamConfig, init: FetchInit, options: UpstreamFetchOptions) => Promise<Response>,
    model: UpstreamModel,
    body: Record<string, unknown>,
    signal: AbortSignal | undefined,
    headers: HttpHeaderLines,
    parser: UpstreamStreamParser<TEvent>,
    opts: UpstreamCallOptions,
  ) => {
    const rawModelId = rawModelIdOf(model);
    return streamingUpstreamCall(
      transport(
        config,
        { method: 'POST', body: jsonRequestBody({ ...body, stream: true, model: rawModelId }), signal },
        { extraHeaders: headers, fetcher: opts.fetcher, wrapUpstreamCall: opts.wrapUpstreamCall },
      ),
      parser,
      rawModelId,
      signal,
    );
  };

  // A catalog may name a model `models/{id}`, as Google's does; the action path
  // takes the bare id.
  const geminiModelIdOf = (model: UpstreamModel): string => rawModelIdOf(model).replace(/^models\//, '');

  const instance: UpstreamInstance = {
    runScheduledTask: async () => {},
    getModels: async (fetcher, manualModels = []) => {
      if (!config.modelsFetch.enabled) return projectCustomModels(record, manualModels);
      const response = await fetchCustomModels(config, fetcher);
      return projectCustomModels(record, manualModels, response);
    },
    callAlphaSearch: (model, body, signal, opts) => call(customFetchAlphaSearch, model, body, signal, headersForCall(opts.headers), opts),
    callOpenAICompletions: (model, body, signal, opts) => call(customFetchOpenAICompletions, model, body, signal, headersForCall(opts.headers), opts),
    callOpenAIChatCompletions: (model, body, signal, opts) => callStreaming(customFetchOpenAIChatCompletions, model, body, signal, headersForCall(opts.headers), parseOpenAIChatCompletionsStream, opts),
    callOpenAIResponses: async (model, body, action, signal, opts) => {
      switch (action) {
      case 'generate': {
        const stream = await callStreaming(customFetchOpenAIResponses, model, body, signal, headersForCall(opts.headers), parseOpenAIResponsesStream, opts);
        return { action: 'generate', ...stream };
      }
      case 'compact': {
        const rawModelId = rawModelIdOf(model);
        const response = await customFetchOpenAIResponsesCompact(
          config,
          { method: 'POST', body: jsonRequestBody({ ...toCompactPayloadShape(body), model: rawModelId }), signal },
          { extraHeaders: headersForCall(opts.headers), fetcher: opts.fetcher, wrapUpstreamCall: opts.wrapUpstreamCall },
        );
        return response.ok
          ? { action: 'compact', ok: true, result: (await response.json()) as OpenAIResponsesCompactionResultEx, modelKey: rawModelId, http: { status: response.status, headers: response.headers } }
          : { action: 'compact', ok: false, http: response, modelKey: rawModelId };
      }
      default:
        action satisfies never;
        throw new Error(`Unhandled OpenAIResponsesAction: ${action as string}`);
      }
    },
    callAnthropicMessages: (model, body, signal, opts) => {
      if (config.clientProfile === 'claude-code') {
        return runWithClaudeCodeAnthropicMessagesProfile(
          {
            upstreamId: record.id,
            model,
            body,
            headers: opts.headers,
            anthropicBeta: opts.anthropicBeta,
          },
          ({ body: wireBody, shaped }) => {
            const rawModelId = rawModelIdOf(model);
            const baseHeaders = shaped
              ? headersForAnthropicMessagesCall([...opts.headers], opts.anthropicBeta)
              : claudeCodeReshapedHeaders(rawModelId, model, opts.anthropicBeta);
            const headers = applyIngressHeaderRules(baseHeaders, opts.headers);
            return callStreaming(customFetchAnthropicMessages, model, wireBody, signal, headers, parseAnthropicMessagesStream, opts);
          },
        );
      }
      return callStreaming(customFetchAnthropicMessages, model, body, signal, headersForAnthropicMessagesCall(headersForCall(opts.headers), opts.anthropicBeta), parseAnthropicMessagesStream, opts);
    },
    callAnthropicMessagesCountTokens: (model, body, signal, opts) => {
      if (config.clientProfile === 'claude-code') {
        const rawModelId = rawModelIdOf(model);
        const shaped = isClaudeCodeShapedRequest({
          headers: new Headers(headersForAnthropicMessagesCall([...opts.headers], opts.anthropicBeta).map(([name, value]) => [name, value])),
          body: { ...body, model: model.id },
        });
        const baseHeaders = shaped
          ? headersForAnthropicMessagesCall([...opts.headers], opts.anthropicBeta)
          : claudeCodeReshapedHeaders(rawModelId, model, opts.anthropicBeta, { stripHelperMethod: true });
        const headers = applyIngressHeaderRules(baseHeaders, opts.headers);
        return call(customFetchAnthropicMessagesCountTokens, model, body, signal, headers, opts);
      }
      return call(customFetchAnthropicMessagesCountTokens, model, body, signal, headersForAnthropicMessagesCall(headersForCall(opts.headers), opts.anthropicBeta), opts);
    },
    callGeminiGenerateContent: (model, body, signal, opts) => {
      const modelId = geminiModelIdOf(model);
      return streamingUpstreamCall(
        customFetchGeminiGenerateContent(config, modelId, { method: 'POST', body: jsonRequestBody(body), signal }, { extraHeaders: headersForCall(opts.headers), fetcher: opts.fetcher, wrapUpstreamCall: opts.wrapUpstreamCall }),
        parseGeminiGenerateContentStream,
        modelId,
        signal,
      );
    },
    callGeminiGenerateContentCountTokens: async (model, body, signal, opts) => {
      const modelId = geminiModelIdOf(model);
      // countTokens reads only `contents` or a whole `generateContentRequest`,
      // and rejects generate fields at its top level. The envelope counts the
      // system instruction, tools, and config too, and requires the model name.
      // https://ai.google.dev/api/tokens#method:-models.counttokens
      const request: GeminiCountTokensPayload = { generateContentRequest: { ...body, model: `models/${modelId}` } };
      const response = await customFetchGeminiGenerateContentCountTokens(
        config,
        modelId,
        { method: 'POST', body: jsonRequestBody(request), signal },
        { extraHeaders: headersForCall(opts.headers), fetcher: opts.fetcher, wrapUpstreamCall: opts.wrapUpstreamCall },
      );
      return { http: response, modelKey: modelId };
    },
    callOpenAIEmbeddings: (model, body, signal, opts) => call(customFetchOpenAIEmbeddings, model, body, signal, headersForCall(opts.headers), opts),
    callOpenAIImagesGenerations: (model, body, signal, opts) => call(customFetchOpenAIImagesGenerations, model, body, signal, headersForCall(opts.headers), opts),
    callOpenAIImagesEdits: async (model, request, signal, opts) => {
      const rawModelId = rawModelIdOf(model);
      const body = await serializeOpenAIImagesEditsRequest(request, rawModelId);
      const response = await customFetchOpenAIImagesEdits(config, { method: 'POST', body, signal }, { extraHeaders: headersForCall(opts.headers), fetcher: opts.fetcher, wrapUpstreamCall: opts.wrapUpstreamCall });
      return { http: response, modelKey: rawModelId };
    },
    callOpenAIAudioTranscriptions: async (model, request, signal, opts) => {
      const rawModelId = rawModelIdOf(model);
      const body = serializeModelFieldOpenAIAudioTranscriptionRequest(request, rawModelId);
      const response = await customFetchOpenAIAudioTranscriptions(config, { method: 'POST', body, signal }, { extraHeaders: headersForCall(opts.headers), fetcher: opts.fetcher, wrapUpstreamCall: opts.wrapUpstreamCall });
      return { http: response, modelKey: rawModelId };
    },
    callRerank: async (model, request, signal, opts) => {
      const target = model.rerankTarget;
      if (target === undefined) throw new Error(`Rerank model ${model.id} has no outbound target`);
      const rawModelId = rawModelIdOf(model);
      const body = serializeRerankRequest(target.protocol, rawModelId, request);
      const response = await customFetchRerank(
        config,
        target.path ?? DEFAULT_RERANK_PATHS[target.protocol],
        { method: 'POST', body: jsonRequestBody(body), signal },
        { extraHeaders: headersForCall(opts.headers), fetcher: opts.fetcher, wrapUpstreamCall: opts.wrapUpstreamCall },
      );
      return { http: response, modelKey: rawModelId, target };
    },
    callDecision: async (model: UpstreamModel, request: CanonicalDecisionRequest, signal: AbortSignal | undefined, opts: UpstreamCallOptions) => {
      const target = model.decisionTarget;
      if (target === undefined) throw new Error(`Decision model ${model.id} has no outbound target`);
      const rawModelId = rawModelIdOf(model);
      const body = serializeDecisionRequest(target.protocol, rawModelId, request);
      const response = await customFetchDecision(
        config,
        target.path ?? DEFAULT_DECISION_PATHS[target.protocol],
        { method: 'POST', body: jsonRequestBody(body), signal },
        { extraHeaders: headersForCall(opts.headers), fetcher: opts.fetcher, wrapUpstreamCall: opts.wrapUpstreamCall },
      );
      return { http: response, modelKey: rawModelId, target };
    },
  };

  const passthroughKeys = config.ingressHeadersRules.flatMap(rule => rule.value === null ? [rule.key] : []);
  const inboundHeaderAllowlist: readonly InboundHeaderMatcher[] = config.clientProfile === 'claude-code'
    ? [...CLAUDE_CODE_INBOUND_HEADER_ALLOWLIST, ...passthroughKeys]
    : passthroughKeys;

  return {
    upstreamId: record.id,
    kind: 'custom',
    name: record.name,
    // Admission only has to carry the headers whose value comes from the
    // client. A rule with a configured value supplies its own value inside
    // this provider, so the client's copy is neither needed nor forwarded.
    // When `clientProfile === 'claude-code'`, genuine Claude Code headers are
    // also admitted so CC-shaped Anthropic Messages requests pass through.
    inboundHeaderAllowlist,
    instance,
  };
};
