import { assertCustomUpstreamRecord, type CustomAuthStyle, type CustomUpstreamConfig } from '../config.ts';
import { ANTHROPIC_VERSION, customEndpointUrl, customGeminiUrl } from '../fetch.ts';
import { customIngressHeaderRulesStage } from './common/stages/ingress-header-rules.ts';
import { appendHeader, hasHeader, setHeader, type HttpHeaders } from '@floway-dev/http';
import { secret } from '@floway-dev/pipeline';
import { DEFAULT_DECISION_PATHS, serializeDecisionRequest } from '@floway-dev/protocols/decision';
import type { GeminiCountTokensPayload } from '@floway-dev/protocols/gemini-generate-content';
import { toCompactPayloadShape } from '@floway-dev/protocols/openai-responses';
import { DEFAULT_RERANK_PATHS, serializeRerankRequest } from '@floway-dev/protocols/rerank';
import {
  createUpstreamDialStage,
  defaultParseResponseConfig,
  encodeJsonBody,
  headersForAnthropicMessagesCall,
  httpTerminal,
  joinBaseAndPath,
  serializeModelFieldOpenAIAudioTranscriptionBody,
  serializeOpenAIImagesEditsBody,
  upstreamEntrySlots,
  upstreamExitSlots,
  upstreamOperationFacts,
  type PrepareUpstreamRequest,
  type UpstreamOperation,
  type UpstreamPipeline,
  type UpstreamPipelines,
} from '@floway-dev/upstream';

// Header precedence: provider defaults < allowed inbound / operator custom headers < auth & content-type.
export const buildCustomRequestHeaders = (
  config: CustomUpstreamConfig,
  authStyle: CustomAuthStyle,
  admittedHeaders: HttpHeaders,
  contentType: string,
): HttpHeaders => {
  let headers: HttpHeaders = admittedHeaders;
  if (config.apiKey !== '' && authStyle === 'x-api-key') {
    if (!hasHeader(headers, 'anthropic-version')) {
      headers = appendHeader(headers, 'anthropic-version', ANTHROPIC_VERSION);
    }
    headers = setHeader(headers, 'x-api-key', secret(config.apiKey));
  } else if (config.apiKey !== '' && authStyle === 'bearer') {
    headers = setHeader(headers, 'Authorization', secret(`Bearer ${config.apiKey}`));
  } else if (config.apiKey !== '' && authStyle === 'x-goog-api-key') {
    headers = setHeader(headers, 'x-goog-api-key', secret(config.apiKey));
  }
  return setHeader(headers, 'Content-Type', contentType);
};

// A catalog may name a model `models/{id}`, as Google's does; the action path
// takes the bare id.
const geminiModelIdOf = (upstreamModelId: string): string => upstreamModelId.replace(/^models\//, '');

const composeCustomPipeline = <Op extends UpstreamOperation>(
  op: Op,
  prepare: PrepareUpstreamRequest<Op>,
): UpstreamPipeline<Op> => {
  const space = upstreamOperationFacts<Op>();
  return space.compose(`custom:${op}`, {
    entry: upstreamEntrySlots<Op>(),
    exit: upstreamExitSlots<Op>(),
    stages: [
      customIngressHeaderRulesStage,
      createUpstreamDialStage<Op>({
        name: `custom:${op}:dial`,
        prepare,
        parse: defaultParseResponseConfig(op),
      }),
    ],
    ending: httpTerminal,
  });
};

export const customPipelines: UpstreamPipelines = {
  openaiChatCompletions: composeCustomPipeline('openaiChatCompletions', ({ upstream, model, payload, 'http.headers': headers }) => {
    const { config } = assertCustomUpstreamRecord(upstream);
    return {
      ok: true,
      value: {
        url: customEndpointUrl(config, '/chat/completions'),
        headers: buildCustomRequestHeaders(config, 'bearer', headers, 'application/json'),
        body: encodeJsonBody({ ...payload, stream: true, model: model.upstreamModelId }),
      },
    };
  }),

  openaiResponses: composeCustomPipeline('openaiResponses', ({ upstream, model, payload, 'http.headers': headers }) => {
    const { config } = assertCustomUpstreamRecord(upstream);
    return {
      ok: true,
      value: {
        url: customEndpointUrl(config, '/responses'),
        headers: buildCustomRequestHeaders(config, 'bearer', headers, 'application/json'),
        body: encodeJsonBody({ ...payload, stream: true, model: model.upstreamModelId }),
      },
    };
  }),

  openaiResponsesCompact: composeCustomPipeline('openaiResponsesCompact', ({ upstream, model, payload, 'http.headers': headers }) => {
    const { config } = assertCustomUpstreamRecord(upstream);
    return {
      ok: true,
      value: {
        url: customEndpointUrl(config, '/responses', '/compact'),
        headers: buildCustomRequestHeaders(config, 'bearer', headers, 'application/json'),
        body: encodeJsonBody({ ...toCompactPayloadShape(payload), model: model.upstreamModelId }),
      },
    };
  }),

  anthropicMessages: composeCustomPipeline('anthropicMessages', ({ upstream, model, payload, 'http.headers': headers }) => {
    const { config } = assertCustomUpstreamRecord(upstream);
    return {
      ok: true,
      value: {
        url: customEndpointUrl(config, '/messages'),
        headers: headersForAnthropicMessagesCall(
          buildCustomRequestHeaders(config, 'x-api-key', headers, 'application/json'),
          payload.anthropicBeta,
        ),
        body: encodeJsonBody({ ...payload.body, stream: true, model: model.upstreamModelId }),
      },
    };
  }),

  anthropicMessagesCountTokens: composeCustomPipeline('anthropicMessagesCountTokens', ({ upstream, model, payload, 'http.headers': headers }) => {
    const { config } = assertCustomUpstreamRecord(upstream);
    return {
      ok: true,
      value: {
        url: customEndpointUrl(config, '/messages', '/count_tokens'),
        headers: headersForAnthropicMessagesCall(
          buildCustomRequestHeaders(config, 'x-api-key', headers, 'application/json'),
          payload.anthropicBeta,
        ),
        body: encodeJsonBody({ ...payload.body, model: model.upstreamModelId }),
      },
    };
  }),

  geminiGenerateContent: composeCustomPipeline('geminiGenerateContent', ({ upstream, model, payload, 'http.headers': headers }) => {
    const { config } = assertCustomUpstreamRecord(upstream);
    const modelId = geminiModelIdOf(model.upstreamModelId);
    return {
      ok: true,
      value: {
        url: customGeminiUrl(config, modelId, 'streamGenerateContent'),
        headers: buildCustomRequestHeaders(config, 'x-goog-api-key', headers, 'application/json'),
        body: encodeJsonBody(payload),
        usageModelKey: modelId,
      },
    };
  }),

  geminiGenerateContentCountTokens: composeCustomPipeline('geminiGenerateContentCountTokens', ({ upstream, model, payload, 'http.headers': headers }) => {
    const { config } = assertCustomUpstreamRecord(upstream);
    const modelId = geminiModelIdOf(model.upstreamModelId);
    // countTokens reads only `contents` or a whole `generateContentRequest`,
    // and rejects generate fields at its top level. The envelope counts the
    // system instruction, tools, and config too, and requires the model name.
    // https://ai.google.dev/api/tokens#method:-models.counttokens
    const request: GeminiCountTokensPayload = { generateContentRequest: { ...payload, model: `models/${modelId}` } };
    return {
      ok: true,
      value: {
        url: customGeminiUrl(config, modelId, 'countTokens'),
        headers: buildCustomRequestHeaders(config, 'x-goog-api-key', headers, 'application/json'),
        body: encodeJsonBody(request),
      },
    };
  }),

  openaiCompletions: composeCustomPipeline('openaiCompletions', ({ upstream, model, payload, 'http.headers': headers }) => {
    const { config } = assertCustomUpstreamRecord(upstream);
    return {
      ok: true,
      value: {
        url: customEndpointUrl(config, '/completions'),
        headers: buildCustomRequestHeaders(config, 'bearer', headers, 'application/json'),
        body: encodeJsonBody({ ...payload, model: model.upstreamModelId }),
      },
    };
  }),

  openaiEmbeddings: composeCustomPipeline('openaiEmbeddings', ({ upstream, model, payload, 'http.headers': headers }) => {
    const { config } = assertCustomUpstreamRecord(upstream);
    return {
      ok: true,
      value: {
        url: customEndpointUrl(config, '/embeddings'),
        headers: buildCustomRequestHeaders(config, 'bearer', headers, 'application/json'),
        body: encodeJsonBody({ ...payload, model: model.upstreamModelId }),
      },
    };
  }),

  openaiImagesGenerations: composeCustomPipeline('openaiImagesGenerations', ({ upstream, model, payload, 'http.headers': headers }) => {
    const { config } = assertCustomUpstreamRecord(upstream);
    return {
      ok: true,
      value: {
        url: customEndpointUrl(config, '/images/generations'),
        headers: buildCustomRequestHeaders(config, 'bearer', headers, 'application/json'),
        body: encodeJsonBody({ ...payload, model: model.upstreamModelId }),
      },
    };
  }),

  openaiImagesEdits: composeCustomPipeline('openaiImagesEdits', ({ upstream, model, payload, 'http.headers': headers }) => {
    const { config } = assertCustomUpstreamRecord(upstream);
    const encoded = serializeOpenAIImagesEditsBody(payload, model.upstreamModelId);
    return {
      ok: true,
      value: {
        url: customEndpointUrl(config, '/images/edits'),
        headers: buildCustomRequestHeaders(config, 'bearer', headers, encoded.contentType),
        body: encoded.body,
      },
    };
  }),

  openaiAudioTranscriptions: composeCustomPipeline('openaiAudioTranscriptions', ({ upstream, model, payload, 'http.headers': headers }) => {
    const { config } = assertCustomUpstreamRecord(upstream);
    const encoded = serializeModelFieldOpenAIAudioTranscriptionBody(payload, model.upstreamModelId);
    return {
      ok: true,
      value: {
        url: customEndpointUrl(config, '/audio/transcriptions'),
        headers: buildCustomRequestHeaders(config, 'bearer', headers, encoded.contentType),
        body: encoded.body,
      },
    };
  }),

  rerank: composeCustomPipeline('rerank', ({ upstream, model, payload, 'http.headers': headers }) => {
    const { config } = assertCustomUpstreamRecord(upstream);
    const target = model.rerankTarget;
    if (target === undefined) throw new Error(`Rerank model ${model.id} has no outbound target`);
    const body = serializeRerankRequest(target.protocol, model.upstreamModelId, payload);
    return {
      ok: true,
      value: {
        url: joinBaseAndPath(config.baseUrl, target.path ?? DEFAULT_RERANK_PATHS[target.protocol]),
        headers: buildCustomRequestHeaders(config, 'bearer', headers, 'application/json'),
        body: encodeJsonBody(body),
      },
    };
  }),

  decision: composeCustomPipeline('decision', ({ upstream, model, payload, 'http.headers': headers }) => {
    const { config } = assertCustomUpstreamRecord(upstream);
    const target = model.decisionTarget;
    if (target === undefined) throw new Error(`Decision model ${model.id} has no outbound target`);
    const body = serializeDecisionRequest(target.protocol, model.upstreamModelId, payload);
    return {
      ok: true,
      value: {
        url: joinBaseAndPath(config.baseUrl, target.path ?? DEFAULT_DECISION_PATHS[target.protocol]),
        headers: buildCustomRequestHeaders(config, 'bearer', headers, 'application/json'),
        body: encodeJsonBody(body),
      },
    };
  }),

  alphaSearch: composeCustomPipeline('alphaSearch', ({ upstream, model, payload, 'http.headers': headers }) => {
    const { config } = assertCustomUpstreamRecord(upstream);
    return {
      ok: true,
      value: {
        url: customEndpointUrl(config, '/alpha/search'),
        headers: buildCustomRequestHeaders(config, 'bearer', headers, 'application/json'),
        body: encodeJsonBody({ ...payload, model: model.upstreamModelId }),
      },
    };
  }),
};
