import {
  internalDebugErrorFields,
  toInternalDebugError,
} from '../../../shared/internal-error.ts';
import {
  jsonErrorHttpResponse,
  panicHttpStatus,
  protocolError,
  type HostErrorRenderer,
} from '../../common/index.ts';
import type { Err } from '@floway-dev/pipeline';
import type {
  CohereErrorBodyEx,
  JinaErrorBodyEx,
  RerankErrorBody,
  RerankSourceProtocol,
  VoyageErrorBodyEx,
} from '@floway-dev/protocols/rerank';
import type { OperationError } from '@floway-dev/upstream';

export const rerankProtocolErrorBody = (
  sourceProtocol: RerankSourceProtocol,
  message: string,
  extension?: Record<string, unknown>,
): CohereErrorBodyEx | JinaErrorBodyEx | VoyageErrorBodyEx => {
  switch (sourceProtocol) {
  case 'cohere-v1':
  case 'cohere-v2':
    return {
      message,
      ...(extension === undefined ? {} : { provider_specific_fields: extension }),
    };
  case 'jina-v1':
  case 'voyage-v1':
    return {
      detail: message,
      ...(extension === undefined ? {} : { provider_specific_fields: extension }),
    };
  default:
    sourceProtocol satisfies never;
    throw new Error(`Unhandled rerank protocol: ${sourceProtocol as string}`);
  }
};

export const rerankGatewayError = (
  sourceProtocol: RerankSourceProtocol,
  status: number,
  message: string,
): Err<OperationError<RerankErrorBody>> =>
  protocolError<RerankErrorBody>(
    status,
    rerankProtocolErrorBody(sourceProtocol, message),
  );

export const rerankUnsupportedUpstreamError = (
  sourceProtocol: RerankSourceProtocol,
) => (upstreamKind: string): Err<OperationError<RerankErrorBody>> =>
  rerankGatewayError(
    sourceProtocol,
    400,
    `Upstream kind '${upstreamKind}' does not support operation 'rerank'.`,
  );

export const rerankWrapNonJsonError = (
  sourceProtocol: RerankSourceProtocol,
) => (text: string, status: number): CohereErrorBodyEx | JinaErrorBodyEx | VoyageErrorBodyEx =>
  rerankProtocolErrorBody(
    sourceProtocol,
    text.trim().length > 0 ? text : `Upstream returned HTTP ${status}`,
  );

const rerankInternalErrorBody = (
  sourceProtocol: RerankSourceProtocol,
  error: unknown,
): CohereErrorBodyEx | JinaErrorBodyEx | VoyageErrorBodyEx => {
  const debug = toInternalDebugError(error);
  return rerankProtocolErrorBody(sourceProtocol, debug.message, {
    type: debug.type,
    ...internalDebugErrorFields(debug),
  });
};

export const renderRerankHostError = (
  sourceProtocol: RerankSourceProtocol,
): HostErrorRenderer => error => {
  switch (error.kind) {
  case 'panic':
    return jsonErrorHttpResponse(panicHttpStatus(error.error), rerankInternalErrorBody(sourceProtocol, error.error));
  case 'authorization_failed':
    return jsonErrorHttpResponse(
      error.failure.status,
      rerankProtocolErrorBody(sourceProtocol, error.failure.message),
    );
  case 'gateway_error':
    return jsonErrorHttpResponse(
      error.status,
      rerankWrapNonJsonError(sourceProtocol)(error.message, error.status),
      error.headers,
    );
  }
};
