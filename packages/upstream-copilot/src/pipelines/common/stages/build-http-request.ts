import { buildCopilotHeaders } from '../../../auth.ts';
import type { CopilotTokenEntry } from '../../../state.ts';
import {
  deleteHeader,
  required,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import type { HttpRequestBody } from '@floway-dev/protocols/common';
import {
  createBuildHttpRequestStage,
  PROTOCOL_OPS,
  type BuildHttpRequestInput,
  type OutboundHttpRequest,
  type ProtocolOp,
} from '@floway-dev/upstream';

export interface CopilotHttpRequestSpec {
  readonly path: string;
  readonly method: string;
  readonly headers?: HttpHeaders;
  readonly body: HttpRequestBody;
}

export const toCopilotOutboundHttpRequest = (
  auth: CopilotTokenEntry,
  spec: CopilotHttpRequestSpec,
): OutboundHttpRequest => {
  const extraHeaders = deleteHeader(spec.headers ?? [], 'authorization');
  return {
    url: `${auth.baseUrl}${spec.path}`,
    method: spec.method,
    headers: buildCopilotHeaders(auth.token, { extraHeaders }),
    body: spec.body,
  };
};

// Consumes `copilot.auth` to produce the complete absolute Copilot endpoint URL
// and Copilot identity headers with `Authorization` owned exclusively by the
// minted Bearer token.
export const createCopilotBuildHttpRequestStage = <Op extends ProtocolOp>(
  op: Op,
  build: (input: BuildHttpRequestInput<Op>) => CopilotHttpRequestSpec,
) =>
  createBuildHttpRequestStage(op, {
    name: `copilot:${PROTOCOL_OPS[op].slug}:build-http-request`,
    needs: {
      'copilot.auth': required<CopilotTokenEntry>(),
    },
    consumes: ['copilot.auth'],
    build: input => toCopilotOutboundHttpRequest(input['copilot.auth'], build(input)),
  });
