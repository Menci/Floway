import { CLAUDE_CODE_INBOUND_HEADER_ALLOWLIST } from './claude-code/index.ts';
import type { ClientProfile } from './profiles.ts';
import type { InboundHeaderMatcher } from '../upstream.ts';

export {
  CLIENT_PROFILES,
  CLIENT_PROFILE_DEFAULT_FLAGS,
  isClientProfile,
  type ClientProfile,
} from './profiles.ts';

export const CLIENT_PROFILE_INBOUND_HEADER_ALLOWLIST: Record<ClientProfile, readonly InboundHeaderMatcher[]> = {
  'claude-code': CLAUDE_CODE_INBOUND_HEADER_ALLOWLIST,
};

export {
  backfillRequiredFields,
  buildBillingBlock,
  buildClaudeCodeReshapedHeaders,
  CLAUDE_CLI_VERSION,
  CLAUDE_CODE_BILLING_BETA,
  CLAUDE_CODE_HEADERS_HAIKU,
  CLAUDE_CODE_HEADERS_SONNET_OPUS,
  CLAUDE_CODE_INBOUND_HEADER_ALLOWLIST,
  claudeCodeAnthropicMessagesBoundary,
  computeCcVersionFingerprint,
  DEFAULT_TEMPLATE_BLOCK,
  headersForClaudeCodeCountTokensCall,
  hoistUserSystemToMessages,
  IDENTITY_BLOCK,
  injectBillingBlock,
  injectDefaultTemplate,
  injectIdentityBlock,
  isClaudeCodeShapedRequest,
  parseMetadataUserID,
  pickClaudeCodeHeaders,
  runWithClaudeCodeAnthropicMessagesProfile,
  synthesizeMetadataUserId,
  type AnthropicMessagesBoundaryCtx,
  type ClaudeCodeAnthropicMessagesProfileOptions,
  type ClaudeCodeAnthropicMessagesShapedCall,
  type ClaudeCodeCountTokensHeadersOptions,
  type ClaudeCodeReshapedHeadersOptions,
  type ClaudeCodeShapedRequestInput,
  type ParsedUserId,
} from './claude-code/index.ts';
