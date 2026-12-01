import { tryDecodeURIComponent } from 'hono/utils/url';

import { jsonHttpResponse, localHttpHead } from '../../../common/lib/errors.ts';
import { parseJsonObjectRequestBody } from '../../../common/lib/parse-body.ts';
import { chatFactsFor, type ChatDelivery } from '../../common/facts.ts';
import {
  geminiGenerateContentInternalErrorPayload,
  geminiGenerateContentRpcErrorPayload,
} from '../lib/errors.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import { isJsonObject } from '@floway-dev/protocols/common';
import type { GeminiGenerateContentPayload } from '@floway-dev/protocols/gemini-generate-content';
import { toInternalDebugError } from '@floway-dev/upstream';

const { defineStage } = chatFactsFor<'geminiGenerateContent'>();

const isGeminiGenerateContentPayload = (value: unknown): value is GeminiGenerateContentPayload =>
  isJsonObject(value) && (value.contents === undefined || Array.isArray(value.contents));

const parseGeminiModelAction = (
  url: string,
): { readonly model: string; readonly stream: boolean } | { readonly error: string } => {
  const raw = /^\/v1(?:beta)?\/models\/(.+)$/.exec(new URL(url, 'http://localhost').pathname)?.[1];
  if (raw === undefined) return { error: 'Missing Gemini model action.' };
  const modelAction = tryDecodeURIComponent(raw);
  const separator = modelAction.lastIndexOf(':');
  if (separator <= 0 || separator === modelAction.length - 1) {
    return { error: `Unknown Gemini model action: ${modelAction}` };
  }
  const action = modelAction.slice(separator + 1);
  if (action !== 'generateContent' && action !== 'streamGenerateContent') {
    return { error: `Unknown Gemini model action: ${action}` };
  }
  return {
    model: modelAction.slice(0, separator).replace(/^models\//, ''),
    stream: action === 'streamGenerateContent',
  };
};

export const parseGeminiGenerateContent = defineStage({
  name: 'geminiGenerateContent.parse',
  through: {
    request: {
      needs: {
        'http.url': required<string>(),
        'http.method': required<string>(),
        'http.body': required<Uint8Array | null>(),
        'serve.startedAt': required<number>(),
      },
      provides: {
        payload: required<GeminiGenerateContentPayload>(),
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
      'http.url': url,
      'http.method': _method,
      'http.body': body,
      'serve.startedAt': _startedAt,
      ...rest
    } = facts;
    const route = parseGeminiModelAction(url);
    if ('error' in route) {
      scope.services.dump?.error('gateway');
      return {
        http: jsonHttpResponse(localHttpHead(404), geminiGenerateContentRpcErrorPayload(404, route.error)),
      };
    }

    scope.services.dump?.requestedModel(route.model);
    const parsed = parseJsonObjectRequestBody(body);
    if (!parsed.ok) {
      scope.services.dump?.failed(parsed.error);
      return {
        http: jsonHttpResponse(
          localHttpHead(500),
          geminiGenerateContentInternalErrorPayload(500, toInternalDebugError(parsed.error)),
        ),
      };
    }

    if (!isGeminiGenerateContentPayload(parsed.value)) {
      scope.services.dump?.error('gateway');
      return {
        http: jsonHttpResponse(
          localHttpHead(400),
          geminiGenerateContentRpcErrorPayload(400, 'Gemini generateContent request body contents must be an array.'),
        ),
      };
    }

    return await scope.next({
      ...rest,
      payload: parsed.value,
      delivery: { stream: route.stream },
      requestedModel: route.model,
    });
  },
});
