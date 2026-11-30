import { dial } from './stages/dial.ts';
import { itemIdMembrane } from './stages/item-id-membrane.ts';
import { parse } from './stages/parse.ts';
import { selectModel } from './stages/select-model.ts';
import { stripImageGeneration } from './stages/strip-image-generation.ts';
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

const space = copilotFactsFor<'openaiResponsesCompact'>();
const fillEmptyNamespaceDescriptions = createResponsesFillEmptyNamespaceDescriptions<'openaiResponsesCompact'>(
  'copilot.openaiResponsesCompact.fillEmptyNamespaceDescriptions',
);
const stripServiceTier = createResponsesStripServiceTier<'openaiResponsesCompact'>(
  'copilot.openaiResponsesCompact.stripServiceTier',
);
const setVisionHeader = createResponsesSetVisionHeader<'openaiResponsesCompact'>(
  'copilot.openaiResponsesCompact.setVisionHeader',
);
const setInitiatorHeader = createResponsesSetInitiatorHeader<'openaiResponsesCompact'>(
  'copilot.openaiResponsesCompact.setInitiatorHeader',
);

export const createOpenAIResponsesCompactPipeline = (
  runtime: CopilotRuntime,
): UpstreamPipeline<'openaiResponsesCompact', UpstreamServices> => space.compose('copilot.openaiResponsesCompact', {
  entry: {
    'http.headers': required<HttpHeaders>(),
    upstream: required<UpstreamSnapshot>(),
    model: required<UpstreamModelSnapshot>(),
    payload: required<UpstreamPayload<'openaiResponsesCompact'>>(),
  },
  exit: {
    http: required<HttpResponseFact | null>(),
    outcome: required<UpstreamOutcome<'openaiResponsesCompact'>>(),
    usageModelKey: optional<string>(),
  },
  stages: [
    stripClientHeaders,
    selectModel,
    setIdentityHeaders,
    createResponsesCompressImages<'openaiResponsesCompact'>('copilot.openaiResponsesCompact.compressImages', runtime),
    fillEmptyNamespaceDescriptions,
    stripServiceTier,
    stripImageGeneration,
    itemIdMembrane,
    setVisionHeader,
    setInitiatorHeader,
    parse,
    dial,
    createAuthorize(runtime),
  ],
  ending: httpTerminal,
});
