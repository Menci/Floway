import { dial } from './stages/dial.ts';
import { parse } from './stages/parse.ts';
import { selectModel } from './stages/select-model.ts';
import type { CopilotRuntime } from '../../../runtime.ts';
import { copilotFactsFor } from '../../common/facts.ts';
import { createAuthorize } from '../../common/stages/authorize.ts';
import { setIdentityHeaders } from '../../common/stages/set-identity-headers.ts';
import { createStripClientHeaders } from '../../common/stages/strip-client-headers.ts';
import { createAnthropicCompressImages } from '../common/stages/anthropic-compress-images.ts';
import { createAnthropicNormalizeBeta } from '../common/stages/anthropic-normalize-beta.ts';
import { createAnthropicSetInitiatorHeader } from '../common/stages/anthropic-set-initiator-header.ts';
import { createAnthropicSetVisionHeader } from '../common/stages/anthropic-set-vision-header.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import {
  httpTerminal,
  type UpstreamModelSnapshot,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamPipeline,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const space = copilotFactsFor<'anthropicMessagesCountTokens'>();
const stripAnthropicClientHeaders = createStripClientHeaders(
  'copilot.anthropicMessagesCountTokens.stripClientHeaders',
  name => name === 'anthropic-beta',
);
const setVisionHeader = createAnthropicSetVisionHeader<'anthropicMessagesCountTokens'>('copilot.anthropicMessagesCountTokens.setVisionHeader');
const setInitiatorHeader = createAnthropicSetInitiatorHeader<'anthropicMessagesCountTokens'>('copilot.anthropicMessagesCountTokens.setInitiatorHeader');
const normalizeAnthropicBeta = createAnthropicNormalizeBeta<'anthropicMessagesCountTokens'>('copilot.anthropicMessagesCountTokens.normalizeAnthropicBeta');

export const createAnthropicMessagesCountTokensPipeline = (
  runtime: CopilotRuntime,
): UpstreamPipeline<'anthropicMessagesCountTokens', UpstreamServices> => space.compose('copilot.anthropicMessagesCountTokens', {
  entry: {
    'http.headers': required<HttpHeaders>(),
    upstream: required<UpstreamSnapshot>(),
    model: required<UpstreamModelSnapshot>(),
    payload: required<UpstreamPayload<'anthropicMessagesCountTokens'>>(),
  },
  exit: {
    http: required<HttpResponseFact | null>(),
    outcome: required<UpstreamOutcome<'anthropicMessagesCountTokens'>>(),
  },
  stages: [
    stripAnthropicClientHeaders,
    selectModel,
    setIdentityHeaders,
    createAnthropicCompressImages<'anthropicMessagesCountTokens'>('copilot.anthropicMessagesCountTokens.compressImages', runtime),
    setVisionHeader,
    setInitiatorHeader,
    normalizeAnthropicBeta,
    parse,
    dial,
    createAuthorize(runtime),
  ],
  ending: httpTerminal,
});
