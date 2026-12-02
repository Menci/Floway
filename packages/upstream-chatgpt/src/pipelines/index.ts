import {
  CHATGPT_ALPHA_SEARCH_PATH,
  CHATGPT_BACKEND_BASE,
  CHATGPT_OPENAI_IMAGES_EDITS_PATH,
  CHATGPT_OPENAI_IMAGES_GENERATIONS_PATH,
} from '../constants.ts';
import { uuidV7 } from '../ids.ts';
import type { ChatGPTAccountCredential } from '../state.ts';
import { chatgptOpenAIResponsesPipeline } from './chat/openai-responses/pipeline.ts';
import { chatgptOperationFacts } from './common/facts.ts';
import {
  buildChatGPTCodexHeaders,
  buildChatGPTImageHeaders,
  CHATGPT_INBOUND_HEADER_ALLOWLIST,
  trimHttpHeader,
} from './common/lib/headers.ts';
import {
  prepareChatGPTResponsesWireRequest,
  stringField,
} from './common/lib/responses-request.ts';
import { createAuthorizeAndRetryStage } from './common/stages/authorize-and-retry.ts';
import { createObserveQuotaStage } from './common/stages/observe-quota.ts';
import {
  createPrepareRequestStage,
  type PreparedChatGPTHttpRequest,
} from './common/stages/prepare-request.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import {
  createHeaderFilterStage,
  createParseResponseStage,
  defaultParseResponseConfig,
  encodeJsonBody,
  httpTerminal,
  serializeOpenAIImagesEditsJsonPayload,
  upstreamEntrySlots,
  type UpstreamOperation,
  type UpstreamOutcome,
  type UpstreamPipeline,
  type UpstreamPipelines,
  type UpstreamRequestEntry,
} from '@floway-dev/upstream';

const composeStandardChatGPTPipeline = <Op extends UpstreamOperation>(options: {
  readonly name: string;
  readonly op: Op;
  readonly quotaPolicy: 'always' | 'when-present';
  readonly requireImagePlan?: boolean;
  readonly prepare: (
    facts: UpstreamRequestEntry<Op>,
    account: ChatGPTAccountCredential,
  ) => PreparedChatGPTHttpRequest;
}): UpstreamPipeline<Op> => chatgptOperationFacts<Op>().compose(options.name, {
  entry: upstreamEntrySlots<Op>(),
  exit: {
    http: required<HttpResponseFact | null>(),
    outcome: required<UpstreamOutcome<Op>>(),
  },
  stages: [
    createHeaderFilterStage(CHATGPT_INBOUND_HEADER_ALLOWLIST, `${options.name}:header-filter`),
    createPrepareRequestStage<Op>({
      name: `${options.name}:prepare`,
      prepare: options.prepare,
    }),
    createAuthorizeAndRetryStage<Op>({
      name: `${options.name}:authorize-and-retry`,
      ...(options.requireImagePlan === undefined ? {} : { requireImagePlan: options.requireImagePlan }),
    }),
    createObserveQuotaStage<Op>({
      name: `${options.name}:observe-quota`,
      quotaPolicy: options.quotaPolicy,
    }),
    createParseResponseStage<Op>(defaultParseResponseConfig(options.op), {
      name: `${options.name}:parse-response`,
    }),
  ],
  ending: httpTerminal,
});

const chatgptOpenAIResponsesCompactPipeline = composeStandardChatGPTPipeline({
  name: 'chatgpt:openai-responses-compact',
  op: 'openaiResponsesCompact',
  quotaPolicy: 'always',
  prepare: (facts, account) => prepareChatGPTResponsesWireRequest({
    action: 'compact',
    headers: facts['http.headers'],
    payload: facts.payload,
    model: facts.model,
    openaiDeviceId: account.openaiDeviceId,
  }),
});

const chatgptOpenAIImagesGenerationsPipeline = composeStandardChatGPTPipeline({
  name: 'chatgpt:openai-images-generations',
  op: 'openaiImagesGenerations',
  quotaPolicy: 'when-present',
  requireImagePlan: true,
  prepare: facts => {
    const turnId = trimHttpHeader(facts['http.headers'], 'x-codex-image-turn-id') ?? uuidV7();
    return {
      url: `${CHATGPT_BACKEND_BASE}${CHATGPT_OPENAI_IMAGES_GENERATIONS_PATH}`,
      method: 'POST',
      headers: buildChatGPTImageHeaders(facts['http.headers'], turnId),
      body: encodeJsonBody({ ...facts.payload, model: facts.model.id }),
    };
  },
});

const chatgptOpenAIImagesEditsPipeline = composeStandardChatGPTPipeline({
  name: 'chatgpt:openai-images-edits',
  op: 'openaiImagesEdits',
  quotaPolicy: 'when-present',
  requireImagePlan: true,
  prepare: facts => {
    const turnId = trimHttpHeader(facts['http.headers'], 'x-codex-image-turn-id') ?? uuidV7();
    return {
      url: `${CHATGPT_BACKEND_BASE}${CHATGPT_OPENAI_IMAGES_EDITS_PATH}`,
      method: 'POST',
      headers: buildChatGPTImageHeaders(facts['http.headers'], turnId),
      body: encodeJsonBody(serializeOpenAIImagesEditsJsonPayload(facts.payload, facts.model.id)),
    };
  },
});

const chatgptAlphaSearchPipeline = composeStandardChatGPTPipeline({
  name: 'chatgpt:alpha-search',
  op: 'alphaSearch',
  quotaPolicy: 'always',
  prepare: (facts, account) => {
    const requestId = stringField(facts.payload, 'id') ?? uuidV7();
    const identity = {
      installationId: account.openaiDeviceId,
      sessionId: requestId,
      threadId: requestId,
      clientRequestId: requestId,
      turnId: uuidV7(),
      windowId: `${requestId}:0`,
    };
    const turnMetadataJson = trimHttpHeader(facts['http.headers'], 'x-codex-turn-metadata');
    return {
      url: `${CHATGPT_BACKEND_BASE}${CHATGPT_ALPHA_SEARCH_PATH}`,
      method: 'POST',
      headers: buildChatGPTCodexHeaders({
        accept: 'application/json',
        identity,
        turnMetadataJson,
        responsesLite: false,
      }),
      body: encodeJsonBody({ ...facts.payload, id: requestId, model: facts.model.id }),
    };
  },
});

export const chatgptPipelines: UpstreamPipelines = {
  openaiResponses: chatgptOpenAIResponsesPipeline,
  openaiResponsesCompact: chatgptOpenAIResponsesCompactPipeline,
  openaiImagesGenerations: chatgptOpenAIImagesGenerationsPipeline,
  openaiImagesEdits: chatgptOpenAIImagesEditsPipeline,
  alphaSearch: chatgptAlphaSearchPipeline,
};
