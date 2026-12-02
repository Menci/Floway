import { CLAUDE_CODE_INBOUND_HEADER_ALLOWLIST } from './lib/shaping.ts';
import { authorizeAndRetryStage } from './stages/authorize-and-retry.ts';
import { observeQuotaStage } from './stages/observe-quota.ts';
import { observeSentinelStage } from './stages/observe-sentinel.ts';
import { shapeRequestStage } from './stages/shape-request.ts';
import {
  createHeaderFilterStage,
  createParseResponseStage,
  defaultParseResponseConfig,
  httpTerminal,
  upstreamEntrySlots,
  upstreamExitSlots,
  upstreamOperationFacts,
  type UpstreamPipeline,
} from '@floway-dev/upstream';

export const claudeCodeAnthropicMessagesPipeline: UpstreamPipeline<'anthropicMessages'> = upstreamOperationFacts<'anthropicMessages'>().compose(
  'claude-code:anthropic-messages',
  {
    entry: upstreamEntrySlots<'anthropicMessages'>(),
    exit: upstreamExitSlots<'anthropicMessages'>(),
    stages: [
      createHeaderFilterStage(CLAUDE_CODE_INBOUND_HEADER_ALLOWLIST, 'claude-code:header-filter'),
      shapeRequestStage,
      authorizeAndRetryStage,
      observeSentinelStage,
      observeQuotaStage,
      createParseResponseStage(defaultParseResponseConfig('anthropicMessages'), {
        name: 'claude-code:parse-response',
      }),
    ],
    ending: httpTerminal,
  },
);
