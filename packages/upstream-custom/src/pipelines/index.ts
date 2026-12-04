import {
  parseCustomUpstreamConfig,
  type CustomAuthStyle,
  type CustomUpstreamConfig,
} from '../config.ts';
import {
  ANTHROPIC_VERSION,
  geminiGenerateContentPath,
  pathOverrideFor,
} from '../fetch.ts';
import {
  filterHeaders,
  getHeaders,
  required,
  secret,
  type HttpHeaderEntry,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import { decodeAnthropicMessagesStream } from '@floway-dev/protocols/anthropic-messages';
import { DEFAULT_DECISION_PATHS, serializeDecisionRequest } from '@floway-dev/protocols/decision';
import {
  decodeGeminiGenerateContentStream,
  type GeminiCountTokensPayload,
} from '@floway-dev/protocols/gemini-generate-content';
import { decodeOpenAIAudioTranscriptionsStream } from '@floway-dev/protocols/openai-audio';
import { decodeOpenAIChatCompletionsStream } from '@floway-dev/protocols/openai-chat-completions';
import { decodeOpenAICompletionsStream } from '@floway-dev/protocols/openai-completions';
import { decodeOpenAIImagesStream } from '@floway-dev/protocols/openai-images';
import { decodeOpenAIResponsesStream, toCompactPayloadShape } from '@floway-dev/protocols/openai-responses';
import { DEFAULT_RERANK_PATHS, serializeRerankRequest } from '@floway-dev/protocols/rerank';
import {
  composeUpstreamPipeline,
  encodeJsonBody,
  joinBaseAndPath,
  serializeModelFieldOpenAIAudioTranscriptionRequest,
  serializeOpenAIImagesEditsRequest,
  upstreamBaseFacts,
  type UpstreamPipelineMap,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const configFromSnapshot = (upstream: UpstreamSnapshot): CustomUpstreamConfig => {
  if (upstream.kind !== 'custom') throw new Error(`Expected custom upstream record, got ${upstream.kind}`);
  return parseCustomUpstreamConfig(upstream.config);
};

// Admission only carries inbound headers whose value comes from the client
// (`value === null`). A configured rule supplies its own value in `prepare`, so
// the client's copy is neither admitted nor forwarded.
export const filterCustomIngressHeadersStage = upstreamBaseFacts.defineStage({
  name: 'custom:filter-headers',
  through: {
    request: {
      needs: {
        'http.headers': required,
        upstream: required,
      },
      provides: {
        'http.headers': required,
      },
    },
  },
  execute: async (facts, scope) => {
    const config = configFromSnapshot(facts.upstream);
    const allowed = new Set<string>();
    for (const rule of config.ingressHeadersRules) {
      if (rule.value === null) allowed.add(rule.key);
    }
    const filtered = allowed.size === 0
      ? []
      : filterHeaders(facts['http.headers'], name => allowed.has(name.toLowerCase()));
    return await scope.next({
      ...facts,
      'http.headers': filtered,
    });
  },
});

export const resolveCustomHeaders = (
  config: CustomUpstreamConfig,
  authStyle: CustomAuthStyle,
  inboundHeaders: HttpHeaders,
  options: {
    readonly contentType?: string;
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
  base.push(['Content-Type', options.contentType ?? 'application/json']);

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

// A catalog may name a model `models/{id}`, as Google's does; the action path
// takes the bare id.
const geminiModelIdOf = (upstreamModelId: string): string => upstreamModelId.replace(/^models\//, '');

export const customPipelines: UpstreamPipelineMap = {
  openaiChatCompletions: composeUpstreamPipeline({
    op: 'openaiChatCompletions',
    name: 'custom:openaiChatCompletions',
    before: [filterCustomIngressHeadersStage],
    prepare: ({ upstream, model, payload, 'http.headers': inboundHeaders }) => {
      const config = configFromSnapshot(upstream);
      return {
        url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/chat/completions')),
        method: 'POST',
        headers: resolveCustomHeaders(config, 'bearer', inboundHeaders),
        body: encodeJsonBody({ ...payload, stream: true, model: model.upstreamModelId }),
      };
    },
    response: {
      mode: 'stream',
      decode: (bytes, signal, { payload }) =>
        decodeOpenAIChatCompletionsStream(bytes, { signal, expectedChoices: payload.n ?? 1 }),
    },
  }),

  openaiResponses: composeUpstreamPipeline({
    op: 'openaiResponses',
    name: 'custom:openaiResponses',
    before: [filterCustomIngressHeadersStage],
    prepare: ({ upstream, model, payload, 'http.headers': inboundHeaders }) => {
      const config = configFromSnapshot(upstream);
      return {
        url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/responses')),
        method: 'POST',
        headers: resolveCustomHeaders(config, 'bearer', inboundHeaders),
        body: encodeJsonBody({ ...payload, stream: true, model: model.upstreamModelId }),
      };
    },
    response: {
      mode: 'stream',
      decode: (bytes, signal) => decodeOpenAIResponsesStream(bytes, { signal }),
    },
  }),

  openaiResponsesCompact: composeUpstreamPipeline({
    op: 'openaiResponsesCompact',
    name: 'custom:openaiResponsesCompact',
    before: [filterCustomIngressHeadersStage],
    prepare: ({ upstream, model, payload, 'http.headers': inboundHeaders }) => {
      const config = configFromSnapshot(upstream);
      return {
        url: joinBaseAndPath(config.baseUrl, `${pathOverrideFor(config, '/responses')}/compact`),
        method: 'POST',
        headers: resolveCustomHeaders(config, 'bearer', inboundHeaders),
        body: encodeJsonBody({ ...toCompactPayloadShape(payload), model: model.upstreamModelId }),
      };
    },
    response: { mode: 'json' },
  }),

  anthropicMessages: composeUpstreamPipeline({
    op: 'anthropicMessages',
    name: 'custom:anthropicMessages',
    before: [filterCustomIngressHeadersStage],
    prepare: ({ upstream, model, payload, 'http.headers': inboundHeaders }) => {
      const config = configFromSnapshot(upstream);
      return {
        url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/messages')),
        method: 'POST',
        headers: resolveCustomHeaders(config, 'x-api-key', inboundHeaders, {
          anthropicBeta: payload.anthropicBeta,
        }),
        body: encodeJsonBody({ ...payload.body, stream: true, model: model.upstreamModelId }),
      };
    },
    response: {
      mode: 'stream',
      decode: (bytes, signal) => decodeAnthropicMessagesStream(bytes, { signal }),
    },
  }),

  anthropicMessagesCountTokens: composeUpstreamPipeline({
    op: 'anthropicMessagesCountTokens',
    name: 'custom:anthropicMessagesCountTokens',
    before: [filterCustomIngressHeadersStage],
    prepare: ({ upstream, model, payload, 'http.headers': inboundHeaders }) => {
      const config = configFromSnapshot(upstream);
      return {
        url: joinBaseAndPath(config.baseUrl, `${pathOverrideFor(config, '/messages')}/count_tokens`),
        method: 'POST',
        headers: resolveCustomHeaders(config, 'x-api-key', inboundHeaders, {
          anthropicBeta: payload.anthropicBeta,
        }),
        body: encodeJsonBody({ ...payload.body, model: model.upstreamModelId }),
      };
    },
    response: { mode: 'json' },
  }),

  geminiGenerateContent: composeUpstreamPipeline({
    op: 'geminiGenerateContent',
    name: 'custom:geminiGenerateContent',
    before: [filterCustomIngressHeadersStage],
    prepare: ({ upstream, model, payload, 'http.headers': inboundHeaders }) => {
      const config = configFromSnapshot(upstream);
      const modelId = geminiModelIdOf(model.upstreamModelId);
      return {
        url: joinBaseAndPath(config.baseUrl, geminiGenerateContentPath(config, modelId, 'streamGenerateContent')),
        method: 'POST',
        headers: resolveCustomHeaders(config, 'x-goog-api-key', inboundHeaders),
        body: encodeJsonBody(payload),
        usageModelKey: modelId,
      };
    },
    response: {
      mode: 'stream',
      decode: (bytes, signal) => decodeGeminiGenerateContentStream(bytes, { signal }),
    },
  }),

  geminiGenerateContentCountTokens: composeUpstreamPipeline({
    op: 'geminiGenerateContentCountTokens',
    name: 'custom:geminiGenerateContentCountTokens',
    before: [filterCustomIngressHeadersStage],
    prepare: ({ upstream, model, payload, 'http.headers': inboundHeaders }) => {
      const config = configFromSnapshot(upstream);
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
        body: encodeJsonBody(request),
      };
    },
    response: { mode: 'json' },
  }),

  openaiCompletions: composeUpstreamPipeline({
    op: 'openaiCompletions',
    name: 'custom:openaiCompletions',
    before: [filterCustomIngressHeadersStage],
    prepare: ({ upstream, model, payload, 'http.headers': inboundHeaders }) => {
      const config = configFromSnapshot(upstream);
      return {
        url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/completions')),
        method: 'POST',
        headers: resolveCustomHeaders(config, 'bearer', inboundHeaders),
        body: encodeJsonBody({ ...payload, model: model.upstreamModelId }),
      };
    },
    response: {
      mode: 'stream-or-json',
      decode: (bytes, signal) => decodeOpenAICompletionsStream(bytes, { signal }),
    },
  }),

  openaiEmbeddings: composeUpstreamPipeline({
    op: 'openaiEmbeddings',
    name: 'custom:openaiEmbeddings',
    before: [filterCustomIngressHeadersStage],
    prepare: ({ upstream, model, payload, 'http.headers': inboundHeaders }) => {
      const config = configFromSnapshot(upstream);
      return {
        url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/embeddings')),
        method: 'POST',
        headers: resolveCustomHeaders(config, 'bearer', inboundHeaders),
        body: encodeJsonBody({ ...payload, model: model.upstreamModelId }),
      };
    },
    response: { mode: 'json' },
  }),

  openaiImagesGenerations: composeUpstreamPipeline({
    op: 'openaiImagesGenerations',
    name: 'custom:openaiImagesGenerations',
    before: [filterCustomIngressHeadersStage],
    prepare: ({ upstream, model, payload, 'http.headers': inboundHeaders }) => {
      const config = configFromSnapshot(upstream);
      return {
        url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/images/generations')),
        method: 'POST',
        headers: resolveCustomHeaders(config, 'bearer', inboundHeaders),
        body: encodeJsonBody({ ...payload, model: model.upstreamModelId }),
      };
    },
    response: {
      mode: 'stream-or-json',
      decode: (bytes, signal) => decodeOpenAIImagesStream(bytes, { signal }),
    },
  }),

  openaiImagesEdits: composeUpstreamPipeline({
    op: 'openaiImagesEdits',
    name: 'custom:openaiImagesEdits',
    before: [filterCustomIngressHeadersStage],
    prepare: ({ upstream, model, payload, 'http.headers': inboundHeaders }) => {
      const config = configFromSnapshot(upstream);
      const serialized = serializeOpenAIImagesEditsRequest(payload, model.upstreamModelId);
      return {
        url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/images/edits')),
        method: 'POST',
        headers: resolveCustomHeaders(config, 'bearer', inboundHeaders, {
          contentType: serialized.contentType,
        }),
        body: serialized.body,
      };
    },
    response: {
      mode: 'stream-or-json',
      decode: (bytes, signal) => decodeOpenAIImagesStream(bytes, { signal }),
    },
  }),

  openaiAudioTranscriptions: composeUpstreamPipeline({
    op: 'openaiAudioTranscriptions',
    name: 'custom:openaiAudioTranscriptions',
    before: [filterCustomIngressHeadersStage],
    prepare: ({ upstream, model, payload, 'http.headers': inboundHeaders }) => {
      const config = configFromSnapshot(upstream);
      const serialized = serializeModelFieldOpenAIAudioTranscriptionRequest(payload, model.upstreamModelId);
      return {
        url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/audio/transcriptions')),
        method: 'POST',
        headers: resolveCustomHeaders(config, 'bearer', inboundHeaders, {
          contentType: serialized.contentType,
        }),
        body: serialized.body,
      };
    },
    response: {
      mode: 'stream-or-bytes',
      decode: (bytes, signal) => decodeOpenAIAudioTranscriptionsStream(bytes, { signal }),
    },
  }),

  rerank: composeUpstreamPipeline({
    op: 'rerank',
    name: 'custom:rerank',
    before: [filterCustomIngressHeadersStage],
    prepare: ({ upstream, model, payload, 'http.headers': inboundHeaders }) => {
      const config = configFromSnapshot(upstream);
      const target = model.rerankTarget;
      if (target === undefined) throw new Error(`Rerank model ${model.id} has no outbound target`);
      const path = target.path ?? DEFAULT_RERANK_PATHS[target.protocol];
      return {
        url: joinBaseAndPath(config.baseUrl, path),
        method: 'POST',
        headers: resolveCustomHeaders(config, 'bearer', inboundHeaders),
        body: encodeJsonBody(serializeRerankRequest(target.protocol, model.upstreamModelId, payload)),
      };
    },
    response: { mode: 'bytes' },
  }),

  decision: composeUpstreamPipeline({
    op: 'decision',
    name: 'custom:decision',
    before: [filterCustomIngressHeadersStage],
    prepare: ({ upstream, model, payload, 'http.headers': inboundHeaders }) => {
      const config = configFromSnapshot(upstream);
      const target = model.decisionTarget;
      if (target === undefined) throw new Error(`Decision model ${model.id} has no outbound target`);
      const path = target.path ?? DEFAULT_DECISION_PATHS[target.protocol];
      return {
        url: joinBaseAndPath(config.baseUrl, path),
        method: 'POST',
        headers: resolveCustomHeaders(config, 'bearer', inboundHeaders),
        body: encodeJsonBody(serializeDecisionRequest(target.protocol, model.upstreamModelId, payload)),
      };
    },
    response: { mode: 'bytes' },
  }),

  alphaSearch: composeUpstreamPipeline({
    op: 'alphaSearch',
    name: 'custom:alphaSearch',
    before: [filterCustomIngressHeadersStage],
    prepare: ({ upstream, model, payload, 'http.headers': inboundHeaders }) => {
      const config = configFromSnapshot(upstream);
      return {
        url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/alpha/search')),
        method: 'POST',
        headers: resolveCustomHeaders(config, 'bearer', inboundHeaders),
        body: encodeJsonBody({ ...payload, model: model.upstreamModelId }),
      };
    },
    response: { mode: 'bytes' },
  }),
};
