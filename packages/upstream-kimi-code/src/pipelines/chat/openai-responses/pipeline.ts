import { dialOpenAIResponses } from './stages/dial.ts';
import { normalizeOpenAIResponsesVendor } from './stages/normalize-vendor.ts';
import type { KimiCodeService } from '../../../probe.ts';
import { kimiCodeFactsFor } from '../../common/facts.ts';
import { dropAllInboundHeaders } from '../../common/lib/request.ts';
import { kimiCodeAuthStage } from '../../common/stages/auth.ts';
import { createRefreshProbesStage } from '../../common/stages/refresh-probes.ts';
import { createStripHeadersStage } from '../../common/stages/strip-headers.ts';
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

const { compose } = kimiCodeFactsFor<'openaiResponses'>();

export const createOpenAIResponsesPipeline = (
  service: KimiCodeService,
): UpstreamPipeline<'openaiResponses', UpstreamServices> => compose('kimi-code.openaiResponses', {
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
    createStripHeadersStage('kimi-code.openaiResponses.strip-headers', dropAllInboundHeaders),
    normalizeOpenAIResponsesVendor,
    dialOpenAIResponses,
    kimiCodeAuthStage,
    createRefreshProbesStage(service),
  ],
  ending: httpTerminal,
});
