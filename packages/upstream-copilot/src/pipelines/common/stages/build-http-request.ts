import { buildCopilotHeaders } from '../../../auth.ts';
import type { CopilotTokenEntry } from '../../../state.ts';
import {
  deleteHeader,
  required,
  type HttpHeaders,
  type RequiredSlot,
  type TypedKeySpec,
} from '@floway-dev/pipeline';
import type { HttpRequestBody } from '@floway-dev/protocols/common';
import {
  createBuildHttpRequestStage,
  PROTOCOL_OPS,
  type BuildHttpRequestInput,
  type ProtocolOp,
} from '@floway-dev/upstream';

export interface CopilotHttpRequestSpec {
  readonly path: string;
  readonly method: string;
  readonly headers?: HttpHeaders;
  readonly body: HttpRequestBody;
}

// Consumes `copilot.auth` to produce the complete absolute Copilot endpoint URL
// and Copilot identity headers with `Authorization` owned exclusively by the
// minted Bearer token.
export const createCopilotBuildHttpRequestStage = <
  Op extends ProtocolOp,
  const ExtraNeeds extends TypedKeySpec = Record<never, never>,
>(
  op: Op,
  build: (input: BuildHttpRequestInput<Op, ExtraNeeds>) => CopilotHttpRequestSpec,
  options?: { readonly needs?: ExtraNeeds },
) =>
  createBuildHttpRequestStage<
    Op,
    { readonly 'copilot.auth': RequiredSlot<CopilotTokenEntry> } & ExtraNeeds,
    readonly ['copilot.auth']
  >(op, {
    name: `copilot:${PROTOCOL_OPS[op].slug}:build-http-request`,
    needs: {
      'copilot.auth': required<CopilotTokenEntry>(),
      ...options?.needs,
    } as { readonly 'copilot.auth': RequiredSlot<CopilotTokenEntry> } & ExtraNeeds,
    consumes: ['copilot.auth'],
    build: input => {
      const auth = (input as unknown as { readonly 'copilot.auth': CopilotTokenEntry })['copilot.auth'];
      const spec = build(input as unknown as BuildHttpRequestInput<Op, ExtraNeeds>);
      const extraHeaders = deleteHeader(spec.headers ?? [], 'authorization');
      return {
        url: `${auth.baseUrl}${spec.path}`,
        method: spec.method,
        headers: buildCopilotHeaders(auth.token, { extraHeaders }),
        body: spec.body,
      };
    },
  });
