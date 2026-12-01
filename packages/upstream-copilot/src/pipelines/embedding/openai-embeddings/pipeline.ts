import { dial } from './stages/dial.ts';
import { parse } from './stages/parse.ts';
import { wrapScalarInput } from './stages/wrap-scalar-input.ts';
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

const space = copilotFactsFor<'openaiEmbeddings'>();
const selectModel = createSelectStaticModel('openaiEmbeddings');

export const createOpenAIEmbeddingsPipeline = (
  runtime: CopilotRuntime,
): UpstreamPipeline<'openaiEmbeddings', UpstreamServices> => space.compose('copilot.openaiEmbeddings', {
  entry: {
    'http.headers': required<HttpHeaders>(),
    upstream: required<UpstreamSnapshot>(),
    model: required<UpstreamModelSnapshot>(),
    payload: required<UpstreamPayload<'openaiEmbeddings'>>(),
  },
  exit: {
    http: required<HttpResponseFact | null>(),
    outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
    usageModelKey: optional<string>(),
  },
  stages: [
    stripClientHeaders,
    selectModel,
    setIdentityHeaders,
    wrapScalarInput,
    parse,
    dial,
    createAuthorize(runtime),
  ],
  ending: httpTerminal,
});
