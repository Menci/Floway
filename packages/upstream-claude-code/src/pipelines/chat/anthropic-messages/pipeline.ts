import { claudeCodeMessagesFacts } from './lib/facts.ts';
import { createAuthorizeAndRetryStage } from './stages/authorize-and-retry.ts';
import { backfillRequiredFields } from './stages/backfill-required-fields.ts';
import { detectShape } from './stages/detect-shape.ts';
import { dial } from './stages/dial.ts';
import { hoistUserSystemToMessages } from './stages/hoist-user-system-to-messages.ts';
import { injectBillingBlock } from './stages/inject-billing-block.ts';
import { injectDefaultTemplate } from './stages/inject-default-template.ts';
import { injectIdentityBlock } from './stages/inject-identity-block.ts';
import { createObserveQuotaStage } from './stages/observe-quota.ts';
import { createObserveSentinelStage } from './stages/observe-sentinel.ts';
import { observeStream } from './stages/observe-stream.ts';
import { parseResponse } from './stages/parse-response.ts';
import { stripHeaders } from './stages/strip-headers.ts';
import { synthesizeMetadataUserId } from './stages/synthesize-metadata-user-id.ts';
import type { ClaudeCodeService } from '../../../service.ts';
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

export const createAnthropicMessagesPipeline = (
  service: ClaudeCodeService,
): UpstreamPipeline<'anthropicMessages', UpstreamServices> => claudeCodeMessagesFacts.compose('claude-code.anthropicMessages', {
  entry: {
    'http.headers': required<HttpHeaders>(),
    upstream: required<UpstreamSnapshot>(),
    model: required<UpstreamModelSnapshot>(),
    payload: required<UpstreamPayload<'anthropicMessages'>>(),
  },
  exit: {
    http: required<HttpResponseFact | null>(),
    outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
  },
  stages: [
    stripHeaders,
    detectShape,
    backfillRequiredFields,
    synthesizeMetadataUserId,
    hoistUserSystemToMessages,
    injectBillingBlock,
    injectIdentityBlock,
    injectDefaultTemplate,
    observeStream,
    parseResponse,
    createObserveSentinelStage(service),
    dial,
    createAuthorizeAndRetryStage(service),
    createObserveQuotaStage(service),
  ],
  ending: httpTerminal,
});
