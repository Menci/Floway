import { anthropicMessagesErrorBody } from './encode-http.ts';
import {
  deleteHeader,
  getHeaders,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import {
  parseAnthropicBetaHeader,
  type AnthropicMessagesPayload,
} from '@floway-dev/protocols/anthropic-messages';
import { isJsonObject, type HttpRequestBody } from '@floway-dev/protocols/common';
import type { AnthropicMessagesUpstreamPayload } from '@floway-dev/upstream';

export type ParsedAnthropicHttpRequest =
  | {
    readonly ok: true;
    readonly modelId: string;
    readonly stream: boolean;
    readonly headers: HttpHeaders;
    readonly payload: AnthropicMessagesUpstreamPayload;
  }
  | {
    readonly ok: false;
    readonly status: number;
    readonly body: Record<string, unknown>;
  };

// Reject `anthropic_beta` / `betas` in the body; the Anthropic Messages protocol
// carries them via the `anthropic-beta` HTTP header.
const bodyBetaRejection = (record: Record<string, unknown>): Record<string, unknown> | null => {
  const param = Object.hasOwn(record, 'anthropic_beta')
    ? 'anthropic_beta'
    : Object.hasOwn(record, 'betas')
      ? 'betas'
      : null;
  if (param === null) return null;
  return {
    error: {
      message: `${param} in the Anthropic Messages request body is not supported; send Anthropic beta flags with the anthropic-beta HTTP header.`,
      type: 'invalid_request_error',
      param,
    },
  };
};

export const parseAnthropicMessagesHttpBody = (
  rawBody: HttpRequestBody,
  headers: HttpHeaders,
): ParsedAnthropicHttpRequest => {
  if (rawBody.kind !== 'json') {
    return {
      ok: false,
      status: 400,
      body: anthropicMessagesErrorBody('invalid_request_error', 'Request body must be valid JSON.'),
    };
  }

  const parsed = rawBody.value;
  if (!isJsonObject(parsed)) {
    return {
      ok: false,
      status: 400,
      body: anthropicMessagesErrorBody('invalid_request_error', 'Request body must be a JSON object.'),
    };
  }

  const betaRejected = bodyBetaRejection(parsed);
  if (betaRejected !== null) {
    return { ok: false, status: 400, body: betaRejected };
  }

  if (typeof parsed.model !== 'string' || parsed.model.length === 0) {
    return {
      ok: false,
      status: 400,
      body: anthropicMessagesErrorBody('invalid_request_error', 'Request body must include a model string.'),
    };
  }

  const rawBetas = getHeaders(headers, 'anthropic-beta');
  const anthropicBeta = parseAnthropicBetaHeader(
    rawBetas.length === 0 ? null : rawBetas.join(','),
  );
  const payload = parsed as unknown as AnthropicMessagesPayload;

  return {
    ok: true,
    modelId: payload.model,
    stream: payload.stream === true,
    headers: deleteHeader(headers, 'anthropic-beta'),
    payload: {
      body: payload,
      anthropicBeta,
    },
  };
};
