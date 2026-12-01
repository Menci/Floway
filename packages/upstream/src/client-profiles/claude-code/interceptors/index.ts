// Claude Code re-mimicry chain. Runs only on the re-mimicry path (callers
// short-circuit to passthrough when the inbound request is already CC-shaped).
//
// Order matters:
//   1. backfill-required-fields         fills max_tokens and temperature when
//                                       the third-party caller omitted them.
//                                       Runs first so the rest of the chain
//                                       (and downstream fingerprint compute
//                                       in inject-billing-block) sees the
//                                       fully-formed CC wire shape.
//   2. synthesize-metadata-user-id      runs early so session_id derives from
//                                       the operator's real first user
//                                       message rather than the synthetic
//                                       <system>...</system> pair that hoist
//                                       injects when system text is present.
//                                       Two conversations sharing a system
//                                       prompt must NOT share a session id,
//                                       or prompt-cache routing and
//                                       rate-limit accounting collapse.
//   3. hoist-user-system-to-messages    captures the caller's system text into
//                                       a synthetic user/assistant pair so the
//                                       three mimicry blocks below own
//                                       `payload.system`.
//   4. inject-billing-block             system[0]: per-request cc_version /
//                                       cch=00000 fingerprint.
//   5. inject-identity-block            system[1]: canonical CC identity text.
//   6. inject-default-template          system[2]: cached boilerplate template
//                                       (carries cache_control:ephemeral).

import { backfillRequiredFields } from './backfill-required-fields.ts';
import { hoistUserSystemToMessages } from './hoist-user-system-to-messages.ts';
import { injectBillingBlock } from './inject-billing-block.ts';
import { injectDefaultTemplate } from './inject-default-template.ts';
import { injectIdentityBlock } from './inject-identity-block.ts';
import { synthesizeMetadataUserId } from './synthesize-metadata-user-id.ts';
import type { AnthropicMessagesBoundaryCtx } from './types.ts';
import type { Interceptor } from '@floway-dev/interceptor';

export type { AnthropicMessagesBoundaryCtx } from './types.ts';
export {
  backfillRequiredFields,
  hoistUserSystemToMessages,
  injectBillingBlock,
  injectDefaultTemplate,
  injectIdentityBlock,
  synthesizeMetadataUserId,
};
export {
  buildBillingBlock,
  computeCcVersionFingerprint,
  DEFAULT_TEMPLATE_BLOCK,
  IDENTITY_BLOCK,
  isLeanPromptModel,
  LEAN_TEMPLATE_BLOCK,
  pickDefaultTemplateBlock,
} from './system-blocks.ts';

export const claudeCodeAnthropicMessagesBoundary = <TResult>(): readonly Interceptor<AnthropicMessagesBoundaryCtx, object, TResult>[] => [
  backfillRequiredFields,
  synthesizeMetadataUserId,
  hoistUserSystemToMessages,
  injectBillingBlock,
  injectIdentityBlock,
  injectDefaultTemplate,
];
