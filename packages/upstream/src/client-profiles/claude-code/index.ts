import { isClaudeCodeShapedRequest, parseMetadataUserID } from './detection.ts';
import { buildClaudeCodeReshapedHeaders } from './headers.ts';
import { claudeCodeAnthropicMessagesBoundary, type AnthropicMessagesBoundaryCtx } from './interceptors/index.ts';
import { headersForAnthropicMessagesCall } from '../../anthropic-messages.ts';
import type { UpstreamModel } from '../../model.ts';
import type { HttpHeaderLines } from '../../options.ts';
import { runInterceptors } from '@floway-dev/interceptor';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';

export {
  isClaudeCodeShapedRequest,
  parseMetadataUserID,
  type ClaudeCodeShapedRequestInput,
  type ParsedUserId,
} from './detection.ts';
export {
  buildClaudeCodeReshapedHeaders,
  CLAUDE_CLI_VERSION,
  CLAUDE_CODE_BILLING_BETA,
  CLAUDE_CODE_HEADERS_HAIKU,
  CLAUDE_CODE_HEADERS_SONNET_OPUS,
  CLAUDE_CODE_INBOUND_HEADER_ALLOWLIST,
  pickClaudeCodeHeaders,
  type ClaudeCodeReshapedHeadersOptions,
} from './headers.ts';
export {
  backfillRequiredFields,
  buildBillingBlock,
  claudeCodeAnthropicMessagesBoundary,
  computeCcVersionFingerprint,
  DEFAULT_TEMPLATE_BLOCK,
  hoistUserSystemToMessages,
  IDENTITY_BLOCK,
  injectBillingBlock,
  injectDefaultTemplate,
  injectIdentityBlock,
  isLeanPromptModel,
  LEAN_TEMPLATE_BLOCK,
  pickDefaultTemplateBlock,
  synthesizeMetadataUserId,
  type AnthropicMessagesBoundaryCtx,
} from './interceptors/index.ts';

export interface ClaudeCodeAnthropicMessagesProfileOptions {
  readonly upstreamId: string;
  readonly model: UpstreamModel;
  readonly rawModelId?: string;
  readonly body: Omit<AnthropicMessagesPayload, 'model'>;
  readonly headers: Headers;
  readonly anthropicBeta: readonly string[];
}

export interface ClaudeCodeAnthropicMessagesShapedCall {
  readonly body: Omit<AnthropicMessagesPayload, 'model'>;
  readonly headers: HttpHeaderLines;
  readonly shaped: boolean;
}

export interface ClaudeCodeCountTokensHeadersOptions {
  readonly model: UpstreamModel;
  readonly rawModelId?: string;
  readonly body: Omit<AnthropicMessagesPayload, 'model'>;
  readonly headers: Headers;
  readonly anthropicBeta: readonly string[];
}

// Resolves wire headers for an Anthropic `/v1/messages/count_tokens` call
// under the Claude Code client profile without mutating the counted payload.
export const headersForClaudeCodeCountTokensCall = (
  options: ClaudeCodeCountTokensHeadersOptions,
): HttpHeaderLines => {
  const passthroughHeaders = headersForAnthropicMessagesCall([...options.headers], options.anthropicBeta);
  const shaped = isClaudeCodeShapedRequest({
    headers: new Headers(passthroughHeaders.map(([name, value]) => [name, value])),
    body: { ...options.body, model: options.model.id },
  });
  if (shaped) return passthroughHeaders;
  return buildClaudeCodeReshapedHeaders(options.rawModelId ?? options.model.upstreamModelId, {
    anthropicBeta: options.anthropicBeta,
    stripBillingAttribution: options.model.enabledFlags.has('strip-billing-attribution'),
  });
};

// Runs an Anthropic Messages call under the Claude Code client profile.
// Detection runs on the unmodified payload plus the admitted Claude Code
// headers and typed anthropic-beta metadata. Requests that already match
// genuine Claude Code shape skip the re-mimicry chain so caller-supplied
// system blocks, metadata, and tool shapes pass through intact; non-CC
// requests run through the shared mimicry interceptor chain first.
export const runWithClaudeCodeAnthropicMessagesProfile = async <TResult>(
  options: ClaudeCodeAnthropicMessagesProfileOptions,
  terminal: (call: ClaudeCodeAnthropicMessagesShapedCall) => Promise<TResult>,
): Promise<TResult> => {
  const ctx: AnthropicMessagesBoundaryCtx = {
    payload: { ...options.body, model: options.model.id },
    model: options.model,
    ...(options.rawModelId !== undefined ? { rawModelId: options.rawModelId } : {}),
    upstreamId: options.upstreamId,
  };

  const passthroughHeaders = headersForAnthropicMessagesCall([...options.headers], options.anthropicBeta);
  const looksShaped = isClaudeCodeShapedRequest({
    headers: new Headers(passthroughHeaders.map(([name, value]) => [name, value])),
    body: ctx.payload,
  });

  const invoke = async (): Promise<TResult> => {
    const rawUserId = ctx.payload.metadata?.user_id;
    const sessionId = typeof rawUserId === 'string' ? parseMetadataUserID(rawUserId)?.sessionId : undefined;
    const headers = looksShaped
      ? passthroughHeaders
      : buildClaudeCodeReshapedHeaders(options.rawModelId ?? options.model.upstreamModelId, {
          anthropicBeta: options.anthropicBeta,
          stripBillingAttribution: options.model.enabledFlags.has('strip-billing-attribution'),
          sessionId,
        });
    const { model: _ignored, ...wireBody } = ctx.payload;
    return await terminal({ body: wireBody, headers, shaped: looksShaped });
  };

  if (looksShaped) return await invoke();

  return await runInterceptors<AnthropicMessagesBoundaryCtx, object, TResult>(
    ctx,
    {},
    claudeCodeAnthropicMessagesBoundary<TResult>(),
    invoke,
  );
};
