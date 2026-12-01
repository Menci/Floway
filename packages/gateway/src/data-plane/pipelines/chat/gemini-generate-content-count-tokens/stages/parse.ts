import { jsonHttpResponse, localHttpHead } from '../../../common/lib/errors.ts';
import { parseJsonRequestBody } from '../../../common/lib/parse-body.ts';
import {
  geminiGenerateContentInternalErrorPayload,
  geminiGenerateContentRpcErrorPayload,
} from '../../gemini-generate-content/lib/errors.ts';
import { geminiGenerateContentCountTokensSpace } from '../lib/facts.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import { isJsonObject } from '@floway-dev/protocols/common';
import type {
  GeminiGenerateContentContent,
  GeminiGenerateContentCountTokensPayload,
  GeminiGenerateContentRequest,
} from '@floway-dev/protocols/gemini-generate-content';
import { toInternalDebugError } from '@floway-dev/upstream';

const extractModelAction = (url: string): string | undefined => {
  const path = new URL(url, 'http://localhost').pathname;
  const match = /^\/v1(?:beta)?\/models\/(.+)$/.exec(path);
  if (match === null) return undefined;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
};

const isGeminiGenerateContentContents = (
  value: unknown,
): value is GeminiGenerateContentContent[] => Array.isArray(value);

const isGeminiGenerateContentRequest = (
  value: unknown,
): value is GeminiGenerateContentRequest =>
  isJsonObject(value) && (value.contents === undefined || Array.isArray(value.contents));

const { defineStage } = geminiGenerateContentCountTokensSpace;

export const parseGeminiGenerateContentCountTokens = defineStage({
  name: 'geminiGenerateContentCountTokens.parse',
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
        payload: required<GeminiGenerateContentCountTokensPayload>(),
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

    const action = extractModelAction(url);
    const match = action === undefined ? null : /^(.+):countTokens$/.exec(action);
    if (match === null) {
      const message = action === undefined
        ? 'Missing Gemini model action.'
        : `Unknown Gemini model action: ${action}`;
      scope.services.dump?.error('gateway');
      return {
        http: jsonHttpResponse(localHttpHead(404), geminiGenerateContentRpcErrorPayload(404, message)),
      };
    }

    const model = match[1].replace(/^models\//, '');
    scope.services.dump?.requestedModel(model);

    const parsed = parseJsonRequestBody(body, { rawNumbers: true });
    if (!parsed.ok || !isJsonObject(parsed.value)) {
      const error = !parsed.ok
        ? parsed.error
        : new TypeError('Expected a Gemini countTokens request object');
      scope.services.dump?.failed(error);
      return {
        http: jsonHttpResponse(
          localHttpHead(500),
          geminiGenerateContentInternalErrorPayload(500, toInternalDebugError(error)),
        ),
      };
    }

    const raw = parsed.value;
    if (raw.generateContentRequest !== undefined) {
      if (!isJsonObject(raw.generateContentRequest)) {
        scope.services.dump?.error('gateway');
        return {
          http: jsonHttpResponse(
            localHttpHead(400),
            geminiGenerateContentRpcErrorPayload(400, 'Gemini countTokens generateContentRequest must be an object.'),
          ),
        };
      }
      if (!isGeminiGenerateContentRequest(raw.generateContentRequest)) {
        scope.services.dump?.error('gateway');
        return {
          http: jsonHttpResponse(
            localHttpHead(400),
            geminiGenerateContentRpcErrorPayload(400, 'Gemini countTokens generateContentRequest.contents must be an array.'),
          ),
        };
      }
      return await scope.next({
        ...rest,
        requestedModel: model,
        payload: { generateContentRequest: raw.generateContentRequest },
      });
    }

    if (raw.contents !== undefined && !isGeminiGenerateContentContents(raw.contents)) {
      scope.services.dump?.error('gateway');
      return {
        http: jsonHttpResponse(
          localHttpHead(400),
          geminiGenerateContentRpcErrorPayload(400, 'Gemini countTokens contents must be an array.'),
        ),
      };
    }

    return await scope.next({
      ...rest,
      requestedModel: model,
      payload: { contents: raw.contents ?? [] },
    });
  },
});
