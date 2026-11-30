import { dial } from './stages/dial.ts';
import { guardToolArgumentWhitespace } from './stages/guard-tool-argument-whitespace.ts';
import { itemIdMembrane } from './stages/item-id-membrane.ts';
import { parse } from './stages/parse.ts';
import { selectModel } from './stages/select-model.ts';
import { stripImageGeneration } from './stages/strip-image-generation.ts';
import { normalizeDeepSeek } from './stages/vendor-deepseek-normalize.ts';
import { normalizeQwen } from './stages/vendor-qwen-normalize.ts';
import type { CopilotRuntime } from '../../../runtime.ts';
import { copilotFactsFor } from '../../common/facts.ts';
import { createAuthorize } from '../../common/stages/authorize.ts';
import { setIdentityHeaders } from '../../common/stages/set-identity-headers.ts';
import { stripClientHeaders } from '../../common/stages/strip-client-headers.ts';
import { createResponsesCompressImages } from '../common/stages/responses-compress-images.ts';
import { createResponsesFillEmptyNamespaceDescriptions } from '../common/stages/responses-fill-empty-namespace-descriptions.ts';
import { createResponsesSetInitiatorHeader } from '../common/stages/responses-set-initiator-header.ts';
import { createResponsesSetVisionHeader } from '../common/stages/responses-set-vision-header.ts';
import { createResponsesStripServiceTier } from '../common/stages/responses-strip-service-tier.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import {
  httpTerminal,
  type UpstreamModelSnapshot,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamPipeline,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const space = copilotFactsFor<'openaiResponses'>();
const fillEmptyNamespaceDescriptions = createResponsesFillEmptyNamespaceDescriptions<'openaiResponses'>(
  'copilot.openaiResponses.fillEmptyNamespaceDescriptions',
);
const stripServiceTier = createResponsesStripServiceTier<'openaiResponses'>(
  'copilot.openaiResponses.stripServiceTier',
);
const setVisionHeader = createResponsesSetVisionHeader<'openaiResponses'>(
  'copilot.openaiResponses.setVisionHeader',
);
const setInitiatorHeader = createResponsesSetInitiatorHeader<'openaiResponses'>(
  'copilot.openaiResponses.setInitiatorHeader',
);

export const createOpenAIResponsesPipeline = (
  runtime: CopilotRuntime,
): UpstreamPipeline<'openaiResponses', UpstreamServices> => space.compose('copilot.openaiResponses', {
  entry: {
    'http.headers': required<HttpHeaders>(),
    upstream: required<UpstreamSnapshot>(),
    model: required<UpstreamModelSnapshot>(),
    payload: required<UpstreamPayload<'openaiResponses'>>(),
  },
  exit: {
    http: required<HttpResponseFact | null>(),
    outcome: required<UpstreamOutcome<'openaiResponses'>>(),
    usageModelKey: optional<string>(),
  },
  stages: [
    stripClientHeaders,
    selectModel,
    setIdentityHeaders,
    normalizeDeepSeek,
    normalizeQwen,
    createResponsesCompressImages<'openaiResponses'>('copilot.openaiResponses.compressImages', runtime),
    fillEmptyNamespaceDescriptions,
    stripServiceTier,
    stripImageGeneration,
    itemIdMembrane,
    guardToolArgumentWhitespace,
    setVisionHeader,
    setInitiatorHeader,
    parse,
    dial,
    createAuthorize(runtime),
  ],
  ending: httpTerminal,
});
