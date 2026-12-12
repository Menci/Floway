import type { Err } from '@floway-dev/pipeline';
import type { AnthropicErrorBodyEx } from '@floway-dev/protocols/anthropic-messages';
import {
  protocolError,
  type OperationError,
} from '@floway-dev/upstream';

export const claudeCodeSynthetic503 = (message: string): Err<OperationError<AnthropicErrorBodyEx>> =>
  protocolError(503, {
    type: 'error',
    error: { type: 'claude_code_upstream_unavailable', message },
  });

export const claudeCodeSynthetic429 = (
  message: string,
  retryAtIso: string,
  now: Date,
): Err<OperationError<AnthropicErrorBodyEx>> => {
  const retryAfterSeconds = Math.max(0, Math.ceil((new Date(retryAtIso).getTime() - now.getTime()) / 1000));
  return protocolError(
    429,
    {
      type: 'error',
      error: { type: 'rate_limit_error', message },
    },
    [['retry-after', String(retryAfterSeconds)]],
  );
};
