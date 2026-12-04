import {
  anthropicMessagesErrorBody,
  anthropicMessagesFacts,
} from './encode-http.ts';
import type {
  GatewayOpFactSpace,
  GatewayOpRequestFacts,
  GatewayOpResponseFacts,
  GatewayServices,
} from '../../common/index.ts';
import {
  deleteHeader,
  getHeaders,
  required,
  unwrapSecret,
  type HttpHeaders,
  type Stage,
} from '@floway-dev/pipeline';
import {
  parseAnthropicBetaHeader,
  type AnthropicMessagesPayload,
} from '@floway-dev/protocols/anthropic-messages';
import { isJsonObject } from '@floway-dev/protocols/common';
import {
  encodeJsonBody,
  type AnthropicMessagesUpstreamPayload,
} from '@floway-dev/upstream';

const textDecoder = new TextDecoder();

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
    readonly body: Uint8Array;
  };

// Reject `anthropic_beta` / `betas` in the body; the Anthropic Messages protocol
// carries them via the `anthropic-beta` HTTP header.
const bodyBetaRejection = (record: Record<string, unknown>): Uint8Array | null => {
  const param = Object.hasOwn(record, 'anthropic_beta')
    ? 'anthropic_beta'
    : Object.hasOwn(record, 'betas')
      ? 'betas'
      : null;
  if (param === null) return null;
  return encodeJsonBody({
    error: {
      message: `${param} in the Anthropic Messages request body is not supported; send Anthropic beta flags with the anthropic-beta HTTP header.`,
      type: 'invalid_request_error',
      param,
    },
  });
};

export const parseAnthropicMessagesHttpBody = (
  rawBody: Uint8Array | null,
  headers: HttpHeaders,
): ParsedAnthropicHttpRequest => {
  if (rawBody === null || rawBody.byteLength === 0) {
    return {
      ok: false,
      status: 400,
      body: encodeJsonBody(anthropicMessagesErrorBody('invalid_request_error', 'Request body must be valid JSON.')),
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(textDecoder.decode(rawBody)) as unknown;
  } catch {
    return {
      ok: false,
      status: 400,
      body: encodeJsonBody(anthropicMessagesErrorBody('invalid_request_error', 'Request body must be valid JSON.')),
    };
  }

  if (!isJsonObject(parsed)) {
    return {
      ok: false,
      status: 400,
      body: encodeJsonBody(anthropicMessagesErrorBody('invalid_request_error', 'Request body must be a JSON object.')),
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
      body: encodeJsonBody(anthropicMessagesErrorBody('invalid_request_error', 'Request body must include a model string.')),
    };
  }

  const rawBetas = getHeaders(headers, 'anthropic-beta');
  const anthropicBeta = parseAnthropicBetaHeader(
    rawBetas.length === 0 ? null : rawBetas.map(unwrapSecret).join(','),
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

export const parseAnthropicMessagesHttpStage = anthropicMessagesFacts.defineStage({
  name: 'anthropic-messages:parse-http',
  through: {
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
  },
  return: {
    'http.status': required,
    'http.headers': required,
    'http.body': required,
  },
  execute: async (facts, scope) => {
    const {
      'http.url': _url,
      'http.method': _method,
      'http.body': rawBody,
      'http.headers': rawHeaders,
      ...rest
    } = facts;

    const parsed = parseAnthropicMessagesHttpBody(rawBody, rawHeaders);
    if (!parsed.ok) {
      scope.services.dump?.error('gateway');
      return {
        'http.status': parsed.status,
        'http.headers': [['content-type', 'application/json']],
        'http.body': parsed.body,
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

export const createParseAnthropicCountTokensHttpStage = (
  space: GatewayOpFactSpace<'anthropicMessagesCountTokens'>,
): Stage<
  GatewayOpRequestFacts<'anthropicMessagesCountTokens'>,
  GatewayOpResponseFacts<'anthropicMessagesCountTokens'>,
  GatewayServices,
  'through'
> =>
  space.defineStage({
    name: 'anthropic-messages:count-tokens:parse-http',
    through: {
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
    },
    return: {
      'http.status': required,
      'http.headers': required,
      'http.body': required,
    },
    execute: async (facts, scope) => {
      const {
        'http.url': _url,
        'http.method': _method,
        'http.body': rawBody,
        'http.headers': rawHeaders,
        ...rest
      } = facts;

      const parsed = parseAnthropicMessagesHttpBody(rawBody, rawHeaders);
      if (!parsed.ok) {
        scope.services.dump?.error('gateway');
        return {
          'http.status': parsed.status,
          'http.headers': [['content-type', 'application/json']],
          'http.body': parsed.body,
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
