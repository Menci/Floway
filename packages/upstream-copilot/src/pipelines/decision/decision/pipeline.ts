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

const space = copilotFactsFor<'decision'>();
const selectModel = createSelectStaticModel('decision');

export const createDecisionPipeline = (
  runtime: CopilotRuntime,
): UpstreamPipeline<'decision', UpstreamServices> => space.compose('copilot.decision', {
  entry: {
    'http.headers': required<HttpHeaders>(),
    upstream: required<UpstreamSnapshot>(),
    model: required<UpstreamModelSnapshot>(),
    payload: required<UpstreamPayload<'decision'>>(),
  },
  exit: {
    http: required<HttpResponseFact | null>(),
    outcome: required<UpstreamOutcome<'decision'>>(),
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
