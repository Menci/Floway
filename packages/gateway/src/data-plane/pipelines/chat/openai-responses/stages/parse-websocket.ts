import { localHttpHead } from '../../../common/lib/errors.ts';
import type { ChatDelivery } from '../../common/facts.ts';
import { openaiResponsesFacts } from '../lib/facts.ts';
import { createOpenAIResponsesResponseId } from '../lib/response-id.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import { isJsonObject, type JsonObject } from '@floway-dev/protocols/common';
import {
  canonicalizeOpenAIResponsesPayload,
  type CanonicalOpenAIResponsesPayload,
} from '@floway-dev/protocols/openai-responses';
import type { ProtocolError, UpstreamOutcome } from '@floway-dev/upstream';

const { defineStage } = openaiResponsesFacts;

export const parseOpenAIResponsesWebSocket = defineStage({
  name: 'openaiResponses.parse-websocket',
  through: {
    request: {
      needs: {
        'ws.message': required<JsonObject>(),
        'ws.responseId': optional<string>(),
        'serve.startedAt': required<number>(),
      },
      provides: {
        payload: required<CanonicalOpenAIResponsesPayload>(),
        delivery: required<ChatDelivery>(),
        requestedModel: required<string>(),
        'ws.responseId': required<string>(),
      },
      consumes: ['serve.startedAt', 'ws.message'],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiResponses'>>(),
    },
  },
  execute(facts, scope) {
    const {
      'serve.startedAt': startedAt,
      'ws.message': wsMessage,
      'ws.responseId': incomingResponseId,
      ...rest
    } = facts;

    const fail = (message: string, fields: { readonly code?: string; readonly param?: string | null } = {}) => {
      scope.services.dump?.error('gateway');
      const outcome: ProtocolError = {
        kind: 'error',
        source: 'local',
        error: {
          error: {
            type: 'invalid_request_error',
            code: 'invalid_request_error',
            message,
            ...fields,
          },
        },
      };
      return Promise.resolve({ http: localHttpHead(400), outcome });
    };

    const { type, event_id: _messageEventId, ...body } = wsMessage;
    if (typeof type !== 'string') {
      return fail('WebSocket message must be a JSON object with a string type.');
    }
    if (type !== 'response.create') {
      return fail(`Unsupported WebSocket event type '${type}'.`);
    }

    const source = isJsonObject(body.response) ? body.response : body;
    const payload = canonicalizeOpenAIResponsesPayload({ ...source, stream: true });
    if (!('input' in payload)) {
      return fail(payload.error.message, payload.error);
    }

    scope.services.dump?.requestedModel(payload.model);
    return scope.next({
      ...rest,
      payload,
      delivery: {
        stream: true,
        createdAt: Math.floor(startedAt / 1000),
      },
      requestedModel: payload.model,
      'ws.responseId': incomingResponseId ?? createOpenAIResponsesResponseId(),
    });
  },
});
