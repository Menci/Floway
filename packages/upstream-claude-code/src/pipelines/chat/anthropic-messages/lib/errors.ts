import type { AnthropicErrorBody } from '@floway-dev/protocols/anthropic-messages';
import {
  protocolErrorResponse,
  type OperationErrorResponse,
} from '@floway-dev/upstream';

export const claudeCodeSynthetic503 = (message: string): OperationErrorResponse<AnthropicErrorBody> =>
  protocolErrorResponse(503, {
    type: 'error',
    error: { type: 'claude_code_upstream_unavailable', message },
  });

export const claudeCodeSynthetic429 = (
  message: string,
  retryAtIso: string,
  now: Date,
): OperationErrorResponse<AnthropicErrorBody> => {
  const retryAfterSeconds = Math.max(0, Math.ceil((new Date(retryAtIso).getTime() - now.getTime()) / 1000));
  return protocolErrorResponse(
    429,
    {
      type: 'error',
      error: { type: 'rate_limit_error', message },
    },
    [['retry-after', String(retryAfterSeconds)]],
  );
};
