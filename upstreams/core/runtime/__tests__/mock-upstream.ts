import { fetchUpstreamModels } from '../src/models-fetch.ts';
import { PROTOCOL_OPS, type ProtocolOp } from '../src/pipeline/ops.ts';
import {
  OPERATION_RESPONSE,
  protocolOpSpaces,
  UPSTREAM_ANTHROPIC_REQUEST,
  UPSTREAM_OPENAI_RESPONSES_REQUEST,
  UPSTREAM_REQUEST,
  upstreamSpace,
  type ProtocolOperationResult,
  type UpstreamPipelineMap,
} from '../src/pipeline/space.ts';
import { attachAnthropicBetaHeaderStage } from '../src/pipeline/stages/attach-anthropic-beta-header.ts';
import {
  createBuildHttpRequestStage,
  type BuildHttpRequestInput,
} from '../src/pipeline/stages/build-http-request.ts';
import {
  createDecodeOpenAIResponsesStage,
  createDecodeProtocolResponseStage,
} from '../src/pipeline/stages/decode-protocol-response.ts';
import { createManageOpenAIResponsesSessionBranch } from '../src/pipeline/stages/manage-openai-responses-session.ts';
import { sendHttpStage } from '../src/pipeline/stages/send-http.ts';
import {
  upstreamRegistry,
  type UpstreamRegistration,
} from '../src/registry.ts';
import { STUB_UPSTREAM_OPTIONS } from './testing.ts';
import type { TextValue } from '@floway-dev/json-shared';
import { compose, defineTerminal, required, type HttpHeaders } from '@floway-dev/pipeline';
import type { ModelPricing } from '@floway-dev/pricing';
import { DEFAULT_DECISION_PATHS } from '@floway-dev/protocols/decision';
import type { GeminiCountTokensPayload } from '@floway-dev/protocols/gemini-generate-content';
import { serializeModelFieldOpenAIAudioTranscriptionRequest } from '@floway-dev/protocols/openai-audio';
import { serializeOpenAIImagesEditsRequest } from '@floway-dev/protocols/openai-images';
import { toCompactPayloadShape } from '@floway-dev/protocols/openai-responses';
import { DEFAULT_RERANK_PATHS } from '@floway-dev/protocols/rerank';
import { serializeDecisionRequest } from '@floway-dev/translate/decision';
import { serializeRerankRequest } from '@floway-dev/translate/rerank';
import {
  joinBaseAndPath,
  type ModelEndpoints,
  type ModelLimits,
  publicModelId,
  requireDecisionTarget,
  requireRerankTarget,
  resolveEffectiveOptions,
  type UpstreamCatalogMode,
  type UpstreamKind,
  type UpstreamModel,
  type UpstreamModelConfig,
  type UpstreamOptionDefaults,
  type UpstreamRecord,
} from '@floway-dev/upstream-shared';

export interface MockUpstreamConfig {
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly endpoints?: ModelEndpoints;
  readonly modelsFetch?: {
    readonly enabled?: boolean;
    readonly endpoint?: string;
  };
  readonly openaiResponsesRetentionSeconds?: number;
}

export interface MockModelListItem {
  readonly id: string;
  readonly display_name?: string;
  readonly kind?: UpstreamModel['kind'];
  readonly endpoints?: ModelEndpoints;
  readonly limits?: ModelLimits;
  readonly generation?: UpstreamModel['generation'];
  readonly pricing?: ModelPricing;
  readonly rerankTarget?: UpstreamModel['rerankTarget'];
  readonly decisionTarget?: UpstreamModel['decisionTarget'];
  readonly opaqueBlobCompatibilityScope?: UpstreamModel['opaqueBlobCompatibilityScope'];
}

const DEFAULT_MOCK_BASE_URL = 'https://mock-upstream.example.com';

const readMockConfig = (config: unknown): MockUpstreamConfig => {
  if (typeof config === 'object' && config !== null && typeof (config as { baseUrl?: unknown }).baseUrl === 'string') {
    return config as MockUpstreamConfig;
  }
  return { baseUrl: DEFAULT_MOCK_BASE_URL };
};

const mockHeaders = (
  config: MockUpstreamConfig,
  extra: HttpHeaders = [],
  includeJsonContentType = true,
): HttpHeaders => {
  const headers: Array<readonly [string, HttpHeaders[number][1]]> = [];
  if (includeJsonContentType) headers.push(['content-type', 'application/json']);
  if (config.apiKey) headers.push(['authorization', `Bearer ${config.apiKey}`]);
  for (const [key, value] of extra) {
    headers.push([key, value]);
  }
  return headers;
};

const buildMockHttpRequest = <Op extends ProtocolOp>(
  op: Op,
  build: (input: BuildHttpRequestInput<Op>, config: MockUpstreamConfig) => {
    url: string;
    method: string;
    headers: HttpHeaders;
    body: ReturnType<Parameters<typeof createBuildHttpRequestStage<Op>>[1]['build']>['body'];
  },
) =>
  createBuildHttpRequestStage(op, {
    name: `mock:${PROTOCOL_OPS[op].slug}:build-http-request`,
    build: input => build(input, readMockConfig(input.upstream.config)),
  });

export const createMockHttpPipelines = (namePrefix = 'mock'): UpstreamPipelineMap => ({
  alphaSearch: compose({
    name: `${namePrefix}:${PROTOCOL_OPS.alphaSearch.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.alphaSearch],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: OPERATION_RESPONSE,
    stages: [
      buildMockHttpRequest('alphaSearch', ({ model, payload }, config) => ({
        url: joinBaseAndPath(config.baseUrl, '/alpha/search'),
        method: 'POST',
        headers: mockHeaders(config),
        body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
      })),
      createDecodeProtocolResponseStage('alphaSearch'),
      sendHttpStage,
    ],
  }),

  openaiCompletions: compose({
    name: `${namePrefix}:${PROTOCOL_OPS.openaiCompletions.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.openaiCompletions],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: OPERATION_RESPONSE,
    stages: [
      buildMockHttpRequest('openaiCompletions', ({ model, payload }, config) => ({
        url: joinBaseAndPath(config.baseUrl, '/completions'),
        method: 'POST',
        headers: mockHeaders(config),
        body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
      })),
      createDecodeProtocolResponseStage('openaiCompletions'),
      sendHttpStage,
    ],
  }),

  openaiChatCompletions: compose({
    name: `${namePrefix}:${PROTOCOL_OPS.openaiChatCompletions.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.openaiChatCompletions],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: OPERATION_RESPONSE,
    stages: [
      buildMockHttpRequest('openaiChatCompletions', ({ model, payload }, config) => ({
        url: joinBaseAndPath(config.baseUrl, '/chat/completions'),
        method: 'POST',
        headers: mockHeaders(config),
        body: { kind: 'json', value: { ...payload, stream: true, model: model.upstreamModelId } },
      })),
      createDecodeProtocolResponseStage('openaiChatCompletions'),
      sendHttpStage,
    ],
  }),

  openaiResponses: compose({
    name: `${namePrefix}:${PROTOCOL_OPS.openaiResponses.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.openaiResponses],
    request: { ...UPSTREAM_OPENAI_RESPONSES_REQUEST, 'inbound.http.headers': required },
    response: OPERATION_RESPONSE,
    stages: [
      createManageOpenAIResponsesSessionBranch({
        name: `${namePrefix}:${PROTOCOL_OPS.openaiResponses.slug}:manage-session`,
        resolveRetentionSeconds: ({ upstream, model }) =>
          model.options.openaiResponsesStore === 'force-false'
            ? 0
            : (readMockConfig(upstream.config).openaiResponsesRetentionSeconds ?? 0),
        resolveScopeKey: ({ upstream }) => {
          const config = readMockConfig(upstream.config);
          return JSON.stringify([joinBaseAndPath(config.baseUrl, '/responses'), config.apiKey ?? '']);
        },
        resolveWebSocketEnabled: () => false,
      }).to({
        ws: compose({
          name: `${namePrefix}:${PROTOCOL_OPS.openaiResponses.slug}:ws`,
          spaces: [upstreamSpace, protocolOpSpaces.openaiResponses],
          request: {
            ...UPSTREAM_OPENAI_RESPONSES_REQUEST,
            'inbound.http.headers': required,
            'outbound.ws.connectionKey': required,
          },
          response: OPERATION_RESPONSE,
          stages: [
            defineTerminal({
              name: `${namePrefix}:${PROTOCOL_OPS.openaiResponses.slug}:ws-unreachable`,
              request: {},
              response: { response: required<ProtocolOperationResult<'openaiResponses'>>() },
              execute: async () => {
                throw new Error('Mock upstream does not support outbound WebSocket');
              },
            }),
          ],
        }),
        http: compose({
          name: `${namePrefix}:${PROTOCOL_OPS.openaiResponses.slug}:http`,
          spaces: [upstreamSpace, protocolOpSpaces.openaiResponses],
          request: { ...UPSTREAM_OPENAI_RESPONSES_REQUEST, 'inbound.http.headers': required },
          response: OPERATION_RESPONSE,
          stages: [
            buildMockHttpRequest('openaiResponses', ({ model, payload, action }, config) => {
              const isCompact = action === 'compact';
              return {
                url: joinBaseAndPath(config.baseUrl, isCompact ? '/responses/compact' : '/responses'),
                method: 'POST',
                headers: mockHeaders(config),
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
    name: `${namePrefix}:${PROTOCOL_OPS.openaiResponsesInputTokens.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.openaiResponsesInputTokens],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: OPERATION_RESPONSE,
    stages: [
      buildMockHttpRequest('openaiResponsesInputTokens', ({ model, payload }, config) => ({
        url: joinBaseAndPath(config.baseUrl, '/responses/input_tokens'),
        method: 'POST',
        headers: mockHeaders(config),
        body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
      })),
      createDecodeProtocolResponseStage('openaiResponsesInputTokens'),
      sendHttpStage,
    ],
  }),

  anthropicMessages: compose({
    name: `${namePrefix}:${PROTOCOL_OPS.anthropicMessages.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.anthropicMessages],
    request: { ...UPSTREAM_ANTHROPIC_REQUEST, 'inbound.http.headers': required },
    response: OPERATION_RESPONSE,
    stages: [
      buildMockHttpRequest('anthropicMessages', ({ model, payload }, config) => ({
        url: joinBaseAndPath(config.baseUrl, '/messages'),
        method: 'POST',
        headers: mockHeaders(config),
        body: { kind: 'json', value: { ...payload, stream: true, model: model.upstreamModelId } },
      })),
      attachAnthropicBetaHeaderStage,
      createDecodeProtocolResponseStage('anthropicMessages'),
      sendHttpStage,
    ],
  }),

  anthropicMessagesCountTokens: compose({
    name: `${namePrefix}:${PROTOCOL_OPS.anthropicMessagesCountTokens.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.anthropicMessagesCountTokens],
    request: { ...UPSTREAM_ANTHROPIC_REQUEST, 'inbound.http.headers': required },
    response: OPERATION_RESPONSE,
    stages: [
      buildMockHttpRequest('anthropicMessagesCountTokens', ({ model, payload }, config) => ({
        url: joinBaseAndPath(config.baseUrl, '/messages/count_tokens'),
        method: 'POST',
        headers: mockHeaders(config),
        body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
      })),
      attachAnthropicBetaHeaderStage,
      createDecodeProtocolResponseStage('anthropicMessagesCountTokens'),
      sendHttpStage,
    ],
  }),

  geminiGenerateContent: compose({
    name: `${namePrefix}:${PROTOCOL_OPS.geminiGenerateContent.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.geminiGenerateContent],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: OPERATION_RESPONSE,
    stages: [
      buildMockHttpRequest('geminiGenerateContent', ({ model, payload }, config) => ({
        url: joinBaseAndPath(config.baseUrl, `/models/${model.upstreamModelId}:streamGenerateContent?alt=sse`),
        method: 'POST',
        headers: mockHeaders(config),
        body: { kind: 'json', value: payload },
      })),
      createDecodeProtocolResponseStage('geminiGenerateContent'),
      sendHttpStage,
    ],
  }),

  geminiGenerateContentCountTokens: compose({
    name: `${namePrefix}:${PROTOCOL_OPS.geminiGenerateContentCountTokens.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.geminiGenerateContentCountTokens],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: OPERATION_RESPONSE,
    stages: [
      buildMockHttpRequest('geminiGenerateContentCountTokens', ({ model, payload }, config) => {
        const request: GeminiCountTokensPayload<TextValue> = {
          generateContentRequest: { ...payload, model: `models/${model.upstreamModelId}` },
        };
        return {
          url: joinBaseAndPath(config.baseUrl, `/models/${model.upstreamModelId}:countTokens`),
          method: 'POST',
          headers: mockHeaders(config),
          body: { kind: 'json', value: request },
        };
      }),
      createDecodeProtocolResponseStage('geminiGenerateContentCountTokens'),
      sendHttpStage,
    ],
  }),

  openaiEmbeddings: compose({
    name: `${namePrefix}:${PROTOCOL_OPS.openaiEmbeddings.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.openaiEmbeddings],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: OPERATION_RESPONSE,
    stages: [
      buildMockHttpRequest('openaiEmbeddings', ({ model, payload }, config) => ({
        url: joinBaseAndPath(config.baseUrl, '/embeddings'),
        method: 'POST',
        headers: mockHeaders(config),
        body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
      })),
      createDecodeProtocolResponseStage('openaiEmbeddings'),
      sendHttpStage,
    ],
  }),

  openaiImagesGenerations: compose({
    name: `${namePrefix}:${PROTOCOL_OPS.openaiImagesGenerations.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.openaiImagesGenerations],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: OPERATION_RESPONSE,
    stages: [
      buildMockHttpRequest('openaiImagesGenerations', ({ model, payload }, config) => ({
        url: joinBaseAndPath(config.baseUrl, '/images/generations'),
        method: 'POST',
        headers: mockHeaders(config),
        body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
      })),
      createDecodeProtocolResponseStage('openaiImagesGenerations'),
      sendHttpStage,
    ],
  }),

  openaiImagesEdits: compose({
    name: `${namePrefix}:${PROTOCOL_OPS.openaiImagesEdits.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.openaiImagesEdits],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: OPERATION_RESPONSE,
    stages: [
      buildMockHttpRequest('openaiImagesEdits', ({ model, payload }, config) => {
        const body = serializeOpenAIImagesEditsRequest(payload, model.upstreamModelId);
        return {
          url: joinBaseAndPath(config.baseUrl, '/images/edits'),
          method: 'POST',
          headers: mockHeaders(config, [], body.kind === 'json'),
          body,
        };
      }),
      createDecodeProtocolResponseStage('openaiImagesEdits'),
      sendHttpStage,
    ],
  }),

  openaiAudioSpeech: compose({
    name: `${namePrefix}:${PROTOCOL_OPS.openaiAudioSpeech.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.openaiAudioSpeech],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: OPERATION_RESPONSE,
    stages: [
      buildMockHttpRequest('openaiAudioSpeech', ({ model, payload }, config) => ({
        url: joinBaseAndPath(config.baseUrl, '/audio/speech'),
        method: 'POST',
        headers: mockHeaders(config),
        body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
      })),
      createDecodeProtocolResponseStage('openaiAudioSpeech'),
      sendHttpStage,
    ],
  }),

  openaiAudioTranscriptions: compose({
    name: `${namePrefix}:${PROTOCOL_OPS.openaiAudioTranscriptions.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.openaiAudioTranscriptions],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: OPERATION_RESPONSE,
    stages: [
      buildMockHttpRequest('openaiAudioTranscriptions', ({ model, payload }, config) => {
        const body = serializeModelFieldOpenAIAudioTranscriptionRequest(payload, model.upstreamModelId);
        return {
          url: joinBaseAndPath(config.baseUrl, '/audio/transcriptions'),
          method: 'POST',
          headers: mockHeaders(config, [], body.kind === 'json'),
          body,
        };
      }),
      createDecodeProtocolResponseStage('openaiAudioTranscriptions'),
      sendHttpStage,
    ],
  }),

  rerank: compose({
    name: `${namePrefix}:${PROTOCOL_OPS.rerank.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.rerank],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: OPERATION_RESPONSE,
    stages: [
      buildMockHttpRequest('rerank', ({ model, payload }, config) => {
        const rerankTarget = requireRerankTarget(model);
        const path = rerankTarget.path ?? DEFAULT_RERANK_PATHS[rerankTarget.protocol];
        return {
          url: joinBaseAndPath(config.baseUrl, path),
          method: 'POST',
          headers: mockHeaders(config),
          body: { kind: 'json', value: serializeRerankRequest(rerankTarget.protocol, model.upstreamModelId, payload) },
        };
      }),
      createDecodeProtocolResponseStage('rerank'),
      sendHttpStage,
    ],
  }),

  decision: compose({
    name: `${namePrefix}:${PROTOCOL_OPS.decision.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.decision],
    request: { ...UPSTREAM_REQUEST, 'inbound.http.headers': required },
    response: OPERATION_RESPONSE,
    stages: [
      buildMockHttpRequest('decision', ({ model, payload }, config) => {
        const decisionTarget = requireDecisionTarget(model);
        const path = decisionTarget.path ?? DEFAULT_DECISION_PATHS[decisionTarget.protocol];
        return {
          url: joinBaseAndPath(config.baseUrl, path),
          method: 'POST',
          headers: mockHeaders(config),
          body: { kind: 'json', value: serializeDecisionRequest(decisionTarget.protocol, model.upstreamModelId, payload) },
        };
      }),
      createDecodeProtocolResponseStage('decision'),
      sendHttpStage,
    ],
  }),
});

const projectMockManualModels = (
  record: UpstreamRecord,
  manualModels: readonly UpstreamModelConfig[],
  defaultOptions: UpstreamOptionDefaults,
): UpstreamModel[] => {
  const config = readMockConfig(record.config);
  return manualModels.map(model => ({
    id: publicModelId(model),
    upstreamModelId: model.upstreamModelId,
    ...(model.display_name !== undefined ? { display_name: model.display_name } : {}),
    kind: model.kind,
    endpoints: model.endpoints ?? config.endpoints ?? { openaiChatCompletions: {} },
    limits: model.limits ?? {},
    ...(model.generation !== undefined ? { generation: model.generation } : {}),
    ...(model.pricing !== undefined ? { pricing: model.pricing } : {}),
    ...(model.rerankTarget !== undefined ? { rerankTarget: model.rerankTarget } : {}),
    ...(model.decisionTarget !== undefined ? { decisionTarget: model.decisionTarget } : {}),
    opaqueBlobCompatibilityScope: model.opaqueBlobCompatibilityScope ?? { bindToUpstream: true },
    options: resolveEffectiveOptions(defaultOptions, [record.optionOverrides, model.optionOverrides]),
  }));
};

const projectMockAutoModels = (
  record: UpstreamRecord,
  items: readonly MockModelListItem[],
  defaultOptions: UpstreamOptionDefaults,
): UpstreamModel[] => {
  const config = readMockConfig(record.config);
  const options = resolveEffectiveOptions(defaultOptions, [record.optionOverrides]);
  return items.map(item => ({
    id: item.id,
    upstreamModelId: item.id,
    ...(item.display_name !== undefined ? { display_name: item.display_name } : {}),
    kind: item.kind ?? 'generation',
    endpoints: item.endpoints ?? config.endpoints ?? { openaiChatCompletions: {} },
    limits: item.limits ?? {},
    ...(item.generation !== undefined ? { generation: item.generation } : {}),
    ...(item.pricing !== undefined ? { pricing: item.pricing } : {}),
    ...(item.rerankTarget !== undefined ? { rerankTarget: item.rerankTarget } : {}),
    ...(item.decisionTarget !== undefined ? { decisionTarget: item.decisionTarget } : {}),
    opaqueBlobCompatibilityScope: item.opaqueBlobCompatibilityScope ?? { bindToUpstream: true },
    options,
  }));
};

export interface MockUpstreamRegistrationOptions {
  readonly kind?: UpstreamKind;
  readonly catalogMode?: UpstreamCatalogMode;
  readonly defaultOptions?: UpstreamOptionDefaults;
  readonly pipelines?: UpstreamPipelineMap;
  readonly getModels?: UpstreamRegistration['getModels'];
  readonly projectManualModels?: UpstreamRegistration['projectManualModels'];
  readonly requiresNetworkForModels?: UpstreamRegistration['requiresNetworkForModels'];
  readonly sameRemoteConnection?: UpstreamRegistration['sameRemoteConnection'];
  readonly runScheduledTask?: UpstreamRegistration['runScheduledTask'];
}

export const createMockUpstreamRegistration = (
  options: MockUpstreamRegistrationOptions = {},
): UpstreamRegistration => {
  const kind = options.kind ?? 'custom';
  const catalogMode = options.catalogMode ?? 'hybrid';
  const defaultOptions: UpstreamOptionDefaults = options.defaultOptions ?? STUB_UPSTREAM_OPTIONS;
  const projectManual = options.projectManualModels ?? (
    catalogMode === 'remote'
      ? undefined
      : (record, manualModels) => projectMockManualModels(record, manualModels, defaultOptions)
  );
  const pipelines = options.pipelines ?? createMockHttpPipelines(`mock-${kind}`);

  const defaultGetModels: UpstreamRegistration['getModels'] = async (record, { fetcher, manualModels = [] }) => {
    const config = readMockConfig(record.config);
    if (catalogMode === 'local-manual' || config.modelsFetch?.enabled === false) {
      return projectMockManualModels(record, manualModels, defaultOptions);
    }
    const url = joinBaseAndPath(config.baseUrl, config.modelsFetch?.endpoint ?? '/models');
    const headers: Record<string, string> = {};
    if (config.apiKey) headers.authorization = `Bearer ${config.apiKey}`;
    const body = await fetchUpstreamModels<readonly MockModelListItem[]>(
      () => fetcher(url, { method: 'GET', headers }),
      json => {
        if (typeof json !== 'object' || json === null || !Array.isArray((json as { data?: unknown }).data)) return null;
        return (json as { data: MockModelListItem[] }).data;
      },
    );
    const autoModels = projectMockAutoModels(record, body, defaultOptions);
    if (catalogMode === 'remote' || manualModels.length === 0) return autoModels;
    const manualProjected = projectMockManualModels(record, manualModels, defaultOptions);
    const manualIds = new Set(manualProjected.map(m => m.upstreamModelId));
    return [...autoModels.filter(m => !manualIds.has(m.upstreamModelId)), ...manualProjected];
  };

  const defaultRequiresNetwork: UpstreamRegistration['requiresNetworkForModels'] = catalogMode === 'hybrid'
    ? record => readMockConfig(record.config).modelsFetch?.enabled !== false
    : undefined;

  const defaultSameRemoteConnection: UpstreamRegistration['sameRemoteConnection'] = (previous, next) => {
    const prevCfg = readMockConfig(previous.config);
    const nextCfg = readMockConfig(next.config);
    return prevCfg.baseUrl === nextCfg.baseUrl
      && prevCfg.apiKey === nextCfg.apiKey
      && prevCfg.modelsFetch?.enabled === nextCfg.modelsFetch?.enabled
      && prevCfg.modelsFetch?.endpoint === nextCfg.modelsFetch?.endpoint;
  };

  const requiresNetwork = options.requiresNetworkForModels ?? defaultRequiresNetwork;

  return {
    kind,
    defaultOptions,
    catalogMode,
    ...(requiresNetwork !== undefined ? { requiresNetworkForModels: requiresNetwork } : {}),
    sameRemoteConnection: options.sameRemoteConnection ?? defaultSameRemoteConnection,
    pipelines,
    getModels: options.getModels ?? defaultGetModels,
    ...(projectManual ? { projectManualModels: projectManual } : {}),
    ...(options.runScheduledTask ? { runScheduledTask: options.runScheduledTask } : {}),
  };
};

// Pure-mock registrations covering all three catalog modes without importing
// any vendor package. Used by gateway/* unit/integration tests.
export const createDefaultMockUpstreamRegistrations = (): readonly UpstreamRegistration[] => [
  createMockUpstreamRegistration({ kind: 'custom', catalogMode: 'hybrid' }),
  createMockUpstreamRegistration({ kind: 'copilot', catalogMode: 'remote' }),
  createMockUpstreamRegistration({ kind: 'azure', catalogMode: 'local-manual' }),
  createMockUpstreamRegistration({ kind: 'vertex', catalogMode: 'local-manual' }),
  createMockUpstreamRegistration({ kind: 'chatgpt', catalogMode: 'remote' }),
  createMockUpstreamRegistration({ kind: 'claude-code', catalogMode: 'remote' }),
  createMockUpstreamRegistration({ kind: 'kimi-code', catalogMode: 'remote' }),
  createMockUpstreamRegistration({ kind: 'ollama', catalogMode: 'hybrid' }),
];

export const installMockUpstreamRegistrations = (
  registrations: readonly UpstreamRegistration[] = createDefaultMockUpstreamRegistrations(),
): readonly UpstreamRegistration[] =>
  upstreamRegistry.replaceAllForTesting(registrations);

export const withMockUpstreamRegistrations = <T>(
  registrations: readonly UpstreamRegistration[],
  fn: () => T,
): T => {
  const previous = upstreamRegistry.replaceAllForTesting(registrations);
  let asyncResult = false;
  try {
    const result = fn();
    if (result instanceof Promise) {
      asyncResult = true;
      return result.finally(() => {
        upstreamRegistry.replaceAllForTesting(previous);
      }) as T;
    }
    return result;
  } finally {
    if (!asyncResult) upstreamRegistry.replaceAllForTesting(previous);
  }
};
