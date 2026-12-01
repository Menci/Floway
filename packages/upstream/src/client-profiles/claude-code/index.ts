import { isClaudeCodeShapedRequest } from './detection.ts';
import { claudeCodeAnthropicMessagesBoundary, type AnthropicMessagesBoundaryCtx } from './interceptors/index.ts';
import { headersForAnthropicMessagesCall } from '../../anthropic-messages.ts';
import type { UpstreamModel } from '../../model.ts';
import { runInterceptors } from '@floway-dev/interceptor';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';

export {
  isClaudeCodeShapedRequest,
  parseMetadataUserID,
  type ClaudeCodeShapedRequestInput,
  type ParsedUserId,
} from './detection.ts';
export {
  CLAUDE_CLI_VERSION,
  CLAUDE_CODE_HEADERS_HAIKU,
  CLAUDE_CODE_HEADERS_SONNET_OPUS,
  CLAUDE_CODE_INBOUND_HEADER_ALLOWLIST,
  pickClaudeCodeHeaders,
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
  synthesizeMetadataUserId,
  type AnthropicMessagesBoundaryCtx,
} from './interceptors/index.ts';

export interface ClaudeCodeAnthropicMessagesProfileOptions {
  readonly upstreamId: string;
  readonly model: UpstreamModel;
  readonly body: Omit<AnthropicMessagesPayload, 'model'>;
  readonly headers: Headers;
  readonly anthropicBeta: readonly string[];
}

export interface ClaudeCodeAnthropicMessagesShapedCall {
  readonly body: Omit<AnthropicMessagesPayload, 'model'>;
  readonly shaped: boolean;
}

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
    upstreamId: options.upstreamId,
  };

  const looksShaped = isClaudeCodeShapedRequest({
    headers: new Headers(
      headersForAnthropicMessagesCall([...options.headers], options.anthropicBeta).map(([name, value]) => [name, value]),
    ),
    body: ctx.payload,
  });

  const invoke = async (): Promise<TResult> => {
    const { model: _ignored, ...wireBody } = ctx.payload;
    return await terminal({ body: wireBody, shaped: looksShaped });
  };

  if (looksShaped) return await invoke();

  return await runInterceptors<AnthropicMessagesBoundaryCtx, object, TResult>(
    ctx,
    {},
    claudeCodeAnthropicMessagesBoundary<TResult>(),
    invoke,
  );
};
