import { dial } from './stages/dial.ts';
import { parse } from './stages/parse.ts';
import type { CopilotRuntime } from '../../../runtime.ts';
import { copilotFactsFor } from '../../common/facts.ts';
import { createAuthorize } from '../../common/stages/authorize.ts';
import { createSelectStaticModel } from '../../common/stages/select-model.ts';
import { setIdentityHeaders } from '../../common/stages/set-identity-headers.ts';
import { stripClientHeaders } from '../../common/stages/strip-client-headers.ts';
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

const space = copilotFactsFor<'openaiImagesGenerations'>();
const selectModel = createSelectStaticModel('openaiImagesGenerations');

export const createOpenAIImagesGenerationsPipeline = (
  runtime: CopilotRuntime,
): UpstreamPipeline<'openaiImagesGenerations', UpstreamServices> => space.compose('copilot.openaiImagesGenerations', {
  entry: {
    'http.headers': required<HttpHeaders>(),
    upstream: required<UpstreamSnapshot>(),
    model: required<UpstreamModelSnapshot>(),
    payload: required<UpstreamPayload<'openaiImagesGenerations'>>(),
  },
  exit: {
    http: required<HttpResponseFact | null>(),
    outcome: required<UpstreamOutcome<'openaiImagesGenerations'>>(),
    usageModelKey: optional<string>(),
  },
  stages: [
    stripClientHeaders,
    selectModel,
    setIdentityHeaders,
    parse,
    dial,
    createAuthorize(runtime),
  ],
  ending: httpTerminal,
});
