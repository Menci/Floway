import { toInternalDebugError } from '../../../shared/internal-error.ts';
import {
  jsonErrorHttpResponse,
  panicHttpStatus,
  protocolError,
  type HostErrorRenderer,
} from '../../common/index.ts';
import { geminiRpcErrorPayload, renderGeminiHostError } from '../../common/lib/gemini-errors.ts';
import { renderOpenAIHostError, wrapNonJsonApiError } from '../../common/lib/openai-errors.ts';
import type { Err } from '@floway-dev/pipeline';
import { openaiErrorBody, type OpenAIErrorExtra } from '@floway-dev/protocols/common';
import type { DecisionProtocol } from '@floway-dev/protocols/decision';
import type { OperationError, ProtocolError } from '@floway-dev/upstream';

// A Gemini Decisions client reads gateway-generated failures in Google's RPC
// error envelope. System One's own errors carry a `detail` body; this gateway
// answers System One clients in the OpenAI envelope.
// https://docs.typesafe.ai/api/errors
export const decisionErrorBody = (
  sourceProtocol: DecisionProtocol,
  status: number,
  message: string,
  extra?: OpenAIErrorExtra,
): ProtocolError<'decision'> =>
  sourceProtocol === 'gemini-decisions'
    ? geminiRpcErrorPayload(status, message, extra === undefined ? undefined : { ...extra })
    : openaiErrorBody(message, 'invalid_request_error', extra);

export const decisionGatewayError = (
  sourceProtocol: DecisionProtocol,
  status: number,
  message: string,
  extra?: OpenAIErrorExtra,
): Err<OperationError<ProtocolError<'decision'>>> =>
  protocolError(status, decisionErrorBody(sourceProtocol, status, message, extra));

export const decisionUnsupportedUpstreamError = (sourceProtocol: DecisionProtocol) => (upstreamKind: string) =>
  decisionGatewayError(
    sourceProtocol,
    400,
    `Upstream kind '${upstreamKind}' does not support operation 'decision'.`,
    { code: 'model_not_supported' },
  );

export const decisionWrapNonJsonError = (sourceProtocol: DecisionProtocol) => (text: string, status: number): ProtocolError<'decision'> =>
  sourceProtocol === 'gemini-decisions'
    ? geminiRpcErrorPayload(status, text.trim().length > 0 ? text.trim() : `Upstream returned HTTP ${status}`)
    : wrapNonJsonApiError(text, status);

const renderSystemOneHostError: HostErrorRenderer = error => {
  switch (error.kind) {
  case 'panic':
    return jsonErrorHttpResponse(panicHttpStatus(error.error), { error: toInternalDebugError(error.error) });
  case 'authorization_failed':
    return jsonErrorHttpResponse(
      error.failure.status,
      openaiErrorBody(error.failure.message, 'authentication_error', { code: error.failure.reason }),
    );
  case 'gateway_error':
    return jsonErrorHttpResponse(
      error.status,
      wrapNonJsonApiError(error.message, error.status),
      error.headers,
    );
  }
};

export const renderDecisionHostError = (sourceProtocol: DecisionProtocol): HostErrorRenderer => {
  switch (sourceProtocol) {
  case 'gemini-decisions': return renderGeminiHostError(panicHttpStatus);
  case 'openai-decisions': return renderOpenAIHostError;
  case 'typesafe-systemone': return renderSystemOneHostError;
  default: sourceProtocol satisfies never; throw new Error(`Unhandled decision protocol: ${sourceProtocol as string}`);
  }
};
