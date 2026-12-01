import { attachCacheControlMarkers } from './stages/attach-cache-control-markers.ts';
import { createCompressImages } from './stages/compress-images.ts';
import { dial } from './stages/dial.ts';
import { guardToolArgumentWhitespace } from './stages/guard-tool-argument-whitespace.ts';
import { parse } from './stages/parse.ts';
import { selectModel } from './stages/select-model.ts';
import { setInitiatorHeader } from './stages/set-initiator-header.ts';
import { setVisionHeader } from './stages/set-vision-header.ts';
import { normalizeDeepSeek } from './stages/vendor-deepseek-normalize.ts';
import { normalizeKimi } from './stages/vendor-kimi-normalize.ts';
import { normalizeMistral } from './stages/vendor-mistral-normalize.ts';
import { normalizeQwen } from './stages/vendor-qwen-normalize.ts';
import type { CopilotRuntime } from '../../../runtime.ts';
import { copilotFactsFor } from '../../common/facts.ts';
import { createAuthorize } from '../../common/stages/authorize.ts';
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

const space = copilotFactsFor<'openaiChatCompletions'>();

export const createOpenAIChatCompletionsPipeline = (
  runtime: CopilotRuntime,
): UpstreamPipeline<'openaiChatCompletions', UpstreamServices> => space.compose('copilot.openaiChatCompletions', {
  entry: {
    'http.headers': required<HttpHeaders>(),
    upstream: required<UpstreamSnapshot>(),
    model: required<UpstreamModelSnapshot>(),
    payload: required<UpstreamPayload<'openaiChatCompletions'>>(),
  },
  exit: {
    http: required<HttpResponseFact | null>(),
    outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
    usageModelKey: optional<string>(),
  },
  stages: [
    stripClientHeaders,
    selectModel,
    setIdentityHeaders,
    normalizeDeepSeek,
    normalizeQwen,
    normalizeKimi,
    normalizeMistral,
    createCompressImages(runtime),
    guardToolArgumentWhitespace,
    attachCacheControlMarkers,
    setInitiatorHeader,
    setVisionHeader,
    parse,
    dial,
    createAuthorize(runtime),
  ],
  ending: httpTerminal,
});
