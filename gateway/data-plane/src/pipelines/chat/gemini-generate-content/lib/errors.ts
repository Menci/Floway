import {
  bufferedBodyText,
  protocolError,
  type HttpOperationError,
  type RenderedHttpError,
} from '../../../common/index.ts';
import { geminiRpcErrorPayload } from '../../../common/lib/gemini-errors.ts';
import { deleteHeader, type Err } from '@floway-dev/pipeline';
import {
  googleRpcHttpStatusCode,
  type GeminiGenerateContentErrorResponse,
} from '@floway-dev/protocols/gemini-generate-content';
import type { TranslateInputError } from '@floway-dev/translate';
import type { OperationError } from '@floway-dev/upstream';

export const geminiGenerateContentGatewayError = (
  status: number,
  message: string,
  extension?: Record<string, unknown>,
): Err<OperationError<GeminiGenerateContentErrorResponse>> => protocolError(
  googleRpcHttpStatusCode(status),
  geminiRpcErrorPayload(status, message, extension),
);

export const geminiGenerateContentInputError = (
  error: TranslateInputError,
): Err<OperationError<GeminiGenerateContentErrorResponse>> => {
  const fields = {
    ...(error.param === undefined ? {} : { param: error.param }),
    ...(error.code === undefined ? {} : { code: error.code }),
  };
  return geminiGenerateContentGatewayError(
    400,
    error.message,
    Object.keys(fields).length > 0 ? fields : undefined,
  );
};

export const geminiGenerateContentMissingModelError = (
  modelId: string,
): Err<OperationError<GeminiGenerateContentErrorResponse>> =>
  geminiGenerateContentGatewayError(404, `Model ${modelId} is not available on any configured upstream.`);

export const geminiGenerateContentUnsupportedModelError = (
  endpoint: 'generate' | 'countTokens',
) => (modelId: string): Err<OperationError<GeminiGenerateContentErrorResponse>> =>
  geminiGenerateContentGatewayError(
    400,
    `Model ${modelId} does not support ${endpoint === 'countTokens' ? 'countTokens' : 'the Gemini generateContent endpoint'}.`,
  );

export const geminiGenerateContentRoutingUnavailableError = (
  message: string,
): Err<OperationError<GeminiGenerateContentErrorResponse>> =>
  geminiGenerateContentGatewayError(400, message);

const renderGeminiGenerateContentHttpErrorBody = (
  error: HttpOperationError,
): { readonly status: number; readonly body: GeminiGenerateContentErrorResponse } => {
  if (error.kind === 'protocol') {
    return {
      status: error.head.status,
      body: error.error as GeminiGenerateContentErrorResponse,
    };
  }
  const status = googleRpcHttpStatusCode(error.head.status);
  const snippet = bufferedBodyText(error.body).trim();
  return {
    status,
    body: geminiRpcErrorPayload(
      status,
      snippet || 'Upstream Gemini generateContent request failed.',
    ),
  };
};

export const renderGeminiGenerateContentError = (
  error: OperationError<unknown>,
): RenderedHttpError => {
  if (error.kind === 'transport') {
    throw error.error;
  }
  if (error.kind === 'aborted') {
    return {
      head: { status: 499, headers: [] },
      body: { kind: 'none' },
    };
  }

  if (error.kind === 'raw' && error.body.kind === 'json') {
    return {
      head: error.head,
      body: error.body,
    };
  }

  const headers = deleteHeader(error.head.headers, 'content-type');
  const { status, body } = renderGeminiGenerateContentHttpErrorBody(error);
  return {
    head: { status, headers },
    body: { kind: 'json', value: body },
  };
};

export const operationErrorToGeminiGenerateContentErrorEvent = (
  error: HttpOperationError,
): GeminiGenerateContentErrorResponse =>
  renderGeminiGenerateContentHttpErrorBody(error).body;
