import {
  internalDebugErrorFields,
  toInternalDebugError,
} from '../../../shared/internal-error.ts';
import {
  jsonErrorHttpResponse,
  protocolError,
  type InboundHttpResponse,
} from '../../common/index.ts';
import type { Err } from '@floway-dev/pipeline';
import type { RerankSourceProtocol } from '@floway-dev/protocols/common';
import type {
  CohereErrorBodyEx,
  JinaErrorBodyEx,
  RerankErrorBody,
  VoyageErrorBodyEx,
} from '@floway-dev/protocols/rerank';
import type { HttpResponseHead, OperationError } from '@floway-dev/upstream';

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

export const rerankBadGatewayError = (
  sourceProtocol: RerankSourceProtocol,
  head: HttpResponseHead,
  error: unknown,
): Err<OperationError<RerankErrorBody>> =>
  protocolError<RerankErrorBody>(
    502,
    rerankInternalErrorBody(sourceProtocol, error),
    head.headers,
  );

export const rerankPanicResponse = (
  sourceProtocol: RerankSourceProtocol,
) => (error: unknown): InboundHttpResponse =>
  jsonErrorHttpResponse(502, rerankInternalErrorBody(sourceProtocol, error));
