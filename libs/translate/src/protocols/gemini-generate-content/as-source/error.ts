import type { IRErrorPayload } from '../../../ir/output/error.ts';
import { errorDetailsOf } from '../../../shared/api-error.ts';
import { isContextExceededError } from '../../../shared/context-window-error.ts';
import { geminiGenerateContentStatusForHttpStatus, type GeminiGenerateContentErrorResponse } from '@floway-dev/protocols/gemini-generate-content';

/**
 * HTTP failures supply an upstream status; streaming failures derive a code from the error kind.
 * Context overflow selects our local 400 code.
 */
export const geminiGenerateContentErrorFromIR = (error: IRErrorPayload, httpStatus?: number): GeminiGenerateContentErrorResponse['error'] => {
  const details = errorDetailsOf(error, ['message']);
  // Preserve unmodeled diagnostic fields in a chosen Struct Any inside details.
  // https://protobuf.dev/reference/protobuf/google.protobuf/#struct
  const extension = details === undefined ? {} : { details: [{ '@type': 'type.googleapis.com/google.protobuf.Struct', value: details }] };
  const code = httpStatus !== undefined && !isContextExceededError(error) ? httpStatus
    : error.code === 'rate_limit_exceeded' || error.type === 'rate_limit_error' ? 429
      : error.code === 'invalid_prompt'
        || error.code === 'content_policy_violation'
        || error.code === 'moderation_blocked'
        || error.type === 'invalid_request_error'
        || isContextExceededError(error) ? 400
        : error.type === 'authentication_error' ? 401
          : error.type === 'permission_error' ? 403
            : error.type === 'not_found_error' ? 404
              : error.type === 'overloaded_error' ? 503 : 500;
  return { code, status: geminiGenerateContentStatusForHttpStatus(code) ?? 'UNKNOWN', message: error.message, ...extension };
};
