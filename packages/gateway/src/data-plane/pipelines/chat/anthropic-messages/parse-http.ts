import { anthropicMessagesErrorBody } from './encode-http.ts';
import { gatewayHttpSpaces } from '../../common/index.ts';
import {
  deleteHeader,
  getHeaders,
  required,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import {
  parseAnthropicBetaHeader,
  type AnthropicMessagesPayload,
} from '@floway-dev/protocols/anthropic-messages';
import { isJsonObject } from '@floway-dev/protocols/common';
import type {
  AnthropicMessagesUpstreamPayload,
  HttpRequestBody,
} from '@floway-dev/upstream';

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

export const parseAnthropicMessagesHttpStage = gatewayHttpSpaces.anthropicMessages.stage.step({
  name: 'anthropic-messages:parse-http',
  request: {
    needs: {
      'http.url': required,
      'http.method': required,
      'http.headers': required,
      'http.body': required,
    },
    consumes: ['http.url', 'http.method', 'http.body'],
    provides: {
      'http.headers': required,
      delivery: required,
      modelId: required,
      payload: required,
    },
  },
  shortCircuit: {
    'http.head': required,
    'http.body': required,
  },
  execute: async (req, scope) => {
    const {
      'http.url': _url,
      'http.method': _method,
      'http.body': rawBody,
      'http.headers': rawHeaders,
      ...rest
    } = req;

    const parsed = parseAnthropicMessagesHttpBody(rawBody, rawHeaders);
    if (!parsed.ok) {
      scope.services.dump?.error('gateway');
      return {
        'http.head': {
          status: parsed.status,
          headers: [['content-type', 'application/json']],
        },
        'http.body': { kind: 'json', value: parsed.body },
      };
    }

    return await scope.next({
      ...rest,
      'http.headers': parsed.headers,
      delivery: { stream: parsed.stream },
      modelId: parsed.modelId,
      payload: parsed.payload,
    });
  },
});

export const parseAnthropicCountTokensHttpStage = gatewayHttpSpaces.anthropicMessagesCountTokens.stage.step({
  name: 'anthropic-messages:count-tokens:parse-http',
  request: {
    needs: {
      'http.url': required,
      'http.method': required,
      'http.headers': required,
      'http.body': required,
    },
    consumes: ['http.url', 'http.method', 'http.body'],
    provides: {
      'http.headers': required,
      modelId: required,
      payload: required,
    },
  },
  shortCircuit: {
    'http.head': required,
    'http.body': required,
  },
  execute: async (req, scope) => {
    const {
      'http.url': _url,
      'http.method': _method,
      'http.body': rawBody,
      'http.headers': rawHeaders,
      ...rest
    } = req;

    const parsed = parseAnthropicMessagesHttpBody(rawBody, rawHeaders);
    if (!parsed.ok) {
      scope.services.dump?.error('gateway');
      return {
        'http.head': {
          status: parsed.status,
          headers: [['content-type', 'application/json']],
        },
        'http.body': { kind: 'json', value: parsed.body },
      };
    }

    return await scope.next({
      ...rest,
      'http.headers': parsed.headers,
      modelId: parsed.modelId,
      payload: parsed.payload,
    });
  },
});
