import {
  upstreamOpSpaces,
  type UpstreamRequest,
  type UpstreamResponse,
  type UpstreamServices,
} from '../space.ts';
import {
  deleteHeader,
  required,
  setHeader,
  type HttpHeaders,
  type Step,
} from '@floway-dev/pipeline';

const ATTACH_ANTHROPIC_BETA_HEADER_SPEC = {
  needs: {
    anthropicBeta: required,
    'outbound.http.headers': required,
  },
  provides: {
    'outbound.http.headers': required,
  },
} as const;

const attachBetaHeader = (
  headers: HttpHeaders,
  anthropicBeta: readonly string[],
): HttpHeaders =>
  anthropicBeta.length > 0
    ? setHeader(headers, 'anthropic-beta', anthropicBeta.join(','))
    : deleteHeader(headers, 'anthropic-beta');

export interface AttachAnthropicBetaHeaderStages {
  readonly anthropicMessages: Step<
    UpstreamRequest<'anthropicMessages'>,
    UpstreamResponse<'anthropicMessages'>,
    UpstreamServices
  >;
  readonly anthropicMessagesCountTokens: Step<
    UpstreamRequest<'anthropicMessagesCountTokens'>,
    UpstreamResponse<'anthropicMessagesCountTokens'>,
    UpstreamServices
  >;
}

// Projects protocol-level `anthropicBeta` flags onto the outbound
// `anthropic-beta` header directly on each Anthropic op Space so upstream
// request builders share one uniform port signature across all ops.
export const attachAnthropicBetaHeaderStages: AttachAnthropicBetaHeaderStages = Object.freeze({
  anthropicMessages: upstreamOpSpaces.anthropicMessages.stage.step({
    name: 'upstream:anthropic-messages:attach-anthropic-beta-header',
    request: ATTACH_ANTHROPIC_BETA_HEADER_SPEC,
    execute: async (req, scope) => await scope.next({
      ...req,
      'outbound.http.headers': attachBetaHeader(req['outbound.http.headers'], req.anthropicBeta),
    }),
  }),
  anthropicMessagesCountTokens: upstreamOpSpaces.anthropicMessagesCountTokens.stage.step({
    name: 'upstream:anthropic-messages-count-tokens:attach-anthropic-beta-header',
    request: ATTACH_ANTHROPIC_BETA_HEADER_SPEC,
    execute: async (req, scope) => await scope.next({
      ...req,
      'outbound.http.headers': attachBetaHeader(req['outbound.http.headers'], req.anthropicBeta),
    }),
  }),
});
