import { toInternalDebugError } from '../../../../shared/internal-error.ts';
import { openaiInternalErrorPayload } from '../../../../shared/openai-errors.ts';
import {
  jsonErrorHttpResponse,
  protocolErrorResponse,
  type InboundHttpResponse,
} from '../../../common/index.ts';
import type { OpenAIErrorBody } from '@floway-dev/protocols/common';
import type { OperationErrorResponse } from '@floway-dev/upstream';

const openaiCompletionsGatewayError = (
  status: number,
  message: string,
): OperationErrorResponse<OpenAIErrorBody> =>
  protocolErrorResponse(status, { error: { message, type: 'invalid_request_error' } });

export const openaiCompletionsMissingModelError = (modelId: string): OperationErrorResponse<OpenAIErrorBody> =>
  openaiCompletionsGatewayError(404, `Model ${modelId} is not available on any configured upstream.`);

export const openaiCompletionsUnsupportedModelError = (modelId: string): OperationErrorResponse<OpenAIErrorBody> =>
  openaiCompletionsGatewayError(400, `Model ${modelId} does not support the /completions endpoint.`);

export const openaiCompletionsPanicResponse = (error: unknown): InboundHttpResponse =>
  jsonErrorHttpResponse(502, openaiInternalErrorPayload(toInternalDebugError(error)));
