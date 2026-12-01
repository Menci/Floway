import { jsonHttpResponse, localHttpHead } from '../../../common/lib/errors.ts';
import { parseJsonObjectRequestBody } from '../../../common/lib/parse-body.ts';
import { chatFactsFor, type ChatDelivery } from '../../common/facts.ts';
import { anthropicMessagesDebugError } from '../lib/errors.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import { isJsonObject } from '@floway-dev/protocols/common';

const { defineStage } = chatFactsFor<'anthropicMessages'>();

const isAnthropicMessagesPayload = (value: unknown): value is AnthropicMessagesPayload =>
  isJsonObject(value) && typeof value.model === 'string' && Array.isArray(value.messages);

export const parseAnthropicMessages = defineStage({
  name: 'anthropicMessages.parse',
  through: {
    request: {
      needs: {
        'http.url': required<string>(),
        'http.method': required<string>(),
        'http.body': required<Uint8Array | null>(),
        'serve.startedAt': required<number>(),
      },
      provides: {
        payload: required<AnthropicMessagesPayload>(),
        delivery: required<ChatDelivery>(),
        requestedModel: required<string>(),
      },
      consumes: ['http.url', 'http.method', 'http.body', 'serve.startedAt'],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
    },
  },
  async execute(facts, scope) {
    const {
      'http.url': _url,
      'http.method': _method,
      'http.body': body,
      'serve.startedAt': _startedAt,
      ...rest
    } = facts;
    const parsed = parseJsonObjectRequestBody(body);
    if (!parsed.ok) {
      scope.services.dump?.failed(parsed.error);
      return {
        http: jsonHttpResponse(localHttpHead(502), anthropicMessagesDebugError(parsed.error)),
      };
    }

    const raw = parsed.value;
    const betaField = Object.hasOwn(raw, 'anthropic_beta')
      ? 'anthropic_beta'
      : Object.hasOwn(raw, 'betas')
        ? 'betas'
        : undefined;
    if (betaField !== undefined) {
      scope.services.dump?.error('gateway');
      return {
        http: jsonHttpResponse(localHttpHead(400), {
          error: {
            message: `${betaField} in the Anthropic Messages request body is not supported; send Anthropic beta flags with the anthropic-beta HTTP header.`,
            type: 'invalid_request_error',
            param: betaField,
          },
        }),
      };
    }

    if (!isAnthropicMessagesPayload(raw)) {
      scope.services.dump?.error('gateway');
      return {
        http: jsonHttpResponse(localHttpHead(400), {
          error: {
            message: 'Anthropic Messages request body must include model string and messages array.',
            type: 'invalid_request_error',
            param: typeof raw.model === 'string' ? 'messages' : 'model',
          },
        }),
      };
    }

    scope.services.dump?.requestedModel(raw.model);
    return await scope.next({
      ...rest,
      payload: raw,
      delivery: { stream: raw.stream === true },
      requestedModel: raw.model,
    });
  },
});
