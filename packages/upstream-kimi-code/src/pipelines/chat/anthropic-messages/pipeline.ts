import { dialAnthropicMessages } from './stages/dial.ts';
import type { KimiCodeService } from '../../../probe.ts';
import { kimiCodeFactsFor } from '../../common/facts.ts';
import { keepAnthropicBetaHeader } from '../../common/lib/request.ts';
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

const { compose } = kimiCodeFactsFor<'anthropicMessages'>();

export const createAnthropicMessagesPipeline = (
  service: KimiCodeService,
): UpstreamPipeline<'anthropicMessages', UpstreamServices> => compose('kimi-code.anthropicMessages', {
  entry: {
    'http.headers': required<HttpHeaders>(),
    upstream: required<UpstreamSnapshot>(),
    model: required<UpstreamModelSnapshot>(),
    payload: required<UpstreamPayload<'anthropicMessages'>>(),
  },
  exit: {
    http: required<HttpResponseFact | null>(),
    outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
    usageModelKey: optional<string>(),
  },
  stages: [
    createStripHeadersStage('kimi-code.anthropicMessages.strip-headers', keepAnthropicBetaHeader),
    dialAnthropicMessages,
    kimiCodeAuthStage,
    createRefreshProbesStage(service),
  ],
  ending: httpTerminal,
});
