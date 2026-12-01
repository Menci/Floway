import { jsonHttpResponse, localHttpHead } from '../../../common/lib/errors.ts';
import { parseJsonRequestBody } from '../../../common/lib/parse-body.ts';
import { anthropicMessagesDebugError } from '../../anthropic-messages/lib/errors.ts';
import { anthropicMessagesCountTokensSpace } from '../lib/facts.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import { generateAnthropicId, type AnthropicMessagesCountTokensPayload } from '@floway-dev/protocols/anthropic-messages';
import { isJsonObject } from '@floway-dev/protocols/common';

const { defineStage } = anthropicMessagesCountTokensSpace;

const isAnthropicMessagesCountTokensPayload = (
  value: Record<string, unknown>,
): value is Record<string, unknown> & AnthropicMessagesCountTokensPayload =>
  typeof value.model === 'string' && value.model.length > 0 && Array.isArray(value.messages);

export const parseAnthropicMessagesCountTokens = defineStage({
  name: 'anthropicMessagesCountTokens.parse',
  through: {
    request: {
      needs: {
        'http.url': required<string>(),
        'http.method': required<string>(),
        'http.body': required<Uint8Array | null>(),
        'serve.startedAt': required<number>(),
      },
      provides: {
        requestedModel: required<string>(),
        payload: required<AnthropicMessagesCountTokensPayload>(),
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

    const parsed = parseJsonRequestBody(body, { rawNumbers: true });
    if (!parsed.ok || !isJsonObject(parsed.value)) {
      const error = !parsed.ok
        ? parsed.error
        : new TypeError('Expected an Anthropic Messages count_tokens request object');
      scope.services.dump?.failed(error);
      return {
        http: jsonHttpResponse(localHttpHead(502), anthropicMessagesDebugError(error)),
      };
    }

    const { value } = parsed;
    const bodyBeta = Object.hasOwn(value, 'anthropic_beta')
      ? 'anthropic_beta'
      : Object.hasOwn(value, 'betas')
        ? 'betas'
        : null;
    if (bodyBeta !== null) {
      scope.services.dump?.error('gateway');
      return {
        http: jsonHttpResponse(localHttpHead(400), {
          error: {
            message: `${bodyBeta} in the Anthropic Messages request body is not supported; send Anthropic beta flags with the anthropic-beta HTTP header.`,
            type: 'invalid_request_error',
            param: bodyBeta,
          },
        }),
      };
    }

    const { max_tokens: _maxTokens, stream: _stream, ...candidate } = value;
    if (!isAnthropicMessagesCountTokensPayload(candidate)) {
      scope.services.dump?.error('gateway');
      return {
        http: jsonHttpResponse(localHttpHead(400), {
          type: 'error',
          error: {
            type: 'invalid_request_error',
            message: 'Anthropic Messages count_tokens requires a model and messages.',
          },
          request_id: generateAnthropicId('req'),
        }),
      };
    }

    scope.services.dump?.requestedModel(candidate.model);
    return await scope.next({
      ...rest,
      requestedModel: candidate.model,
      payload: candidate,
    });
  },
});
