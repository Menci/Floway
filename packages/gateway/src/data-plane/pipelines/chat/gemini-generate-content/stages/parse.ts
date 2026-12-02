import { parseGeminiModelActionPathname } from '../../../../http/routes-table.ts';
import { parseJsonBytes } from '../../../common/lib/body-reader.ts';
import { localErrorResponse } from '../../../common/lib/errors.ts';
import {
  chatOperationFacts,
  type GeminiGenerateContentDelivery,
} from '../../common/facts.ts';
import { geminiLocalProtocolError } from '../../common/lib/protocol-errors.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import { isJsonObject } from '@floway-dev/protocols/common';
import type { GeminiGenerateContentPayload } from '@floway-dev/protocols/gemini-generate-content';

export const parseGeminiGenerateContentStage = chatOperationFacts<
  'geminiGenerateContent',
  GeminiGenerateContentDelivery
>().defineStage({
  name: 'parse:gemini-generate-content',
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
        payload: required<GeminiGenerateContentPayload>(),
        delivery: required<GeminiGenerateContentDelivery>(),
      },
      consumes: ['http.url', 'http.method', 'http.body', 'serve.startedAt'],
    },
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
      },
    },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
    },
  },
  execute: async (facts, scope) => {
    const pathname = new URL(facts['http.url']).pathname;
    const actionInfo = parseGeminiModelActionPathname(pathname);
    if (actionInfo === null) {
      scope.services.dump?.error('gateway');
      return localErrorResponse(geminiLocalProtocolError(404, 'Missing Gemini model action.'), 'gemini');
    }
    if (actionInfo.kind === 'invalid') {
      scope.services.dump?.error('gateway');
      return localErrorResponse(geminiLocalProtocolError(404, `Unknown Gemini model action: ${actionInfo.raw}`), 'gemini');
    }
    if (actionInfo.action !== 'generateContent' && actionInfo.action !== 'streamGenerateContent') {
      scope.services.dump?.error('gateway');
      return localErrorResponse(geminiLocalProtocolError(404, `Unknown Gemini model action: ${actionInfo.action}`), 'gemini');
    }

    const parsed = parseJsonBytes(facts['http.body'] ?? new Uint8Array(0));
    if (!parsed.ok) {
      scope.services.dump?.error('gateway');
      return localErrorResponse(geminiLocalProtocolError(400, `Invalid JSON request body: ${parsed.message}`), 'gemini');
    }
    if (!isJsonObject(parsed.value)) {
      scope.services.dump?.error('gateway');
      return localErrorResponse(geminiLocalProtocolError(400, 'Gemini generateContent request body must be an object.'), 'gemini');
    }
    if (!Array.isArray(parsed.value.contents)) {
      scope.services.dump?.error('gateway');
      return localErrorResponse(geminiLocalProtocolError(400, 'Gemini generateContent request body must include a contents array.'), 'gemini');
    }

    const payload = parsed.value as unknown as GeminiGenerateContentPayload;
    const stream = actionInfo.action === 'streamGenerateContent';

    scope.services.dump?.requestedModel(actionInfo.model);
    scope.services.dump?.setWantsStream(stream);

    const {
      'http.url': _url,
      'http.method': _method,
      'http.body': _body,
      'serve.startedAt': _startedAt,
      ...rest
    } = facts;
    return await scope.next({
      ...rest,
      requestedModel: actionInfo.model,
      payload,
      delivery: { stream },
    });
  },
});
