import { parseJsonBytes } from '../../../common/lib/body-reader.ts';
import { localErrorResponse } from '../../../common/lib/error-envelope.ts';
import { chatOperationFacts } from '../../common/facts.ts';
import { geminiLocalProtocolError } from '../../common/lib/protocol-errors.ts';
import { parseGeminiModelActionPathname } from '../../gemini-generate-content/lib/pathname.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import { isJsonObject } from '@floway-dev/protocols/common';
import type {
  GeminiCountTokensPayload,
  GeminiGenerateContentPayload,
} from '@floway-dev/protocols/gemini-generate-content';

// `:countTokens` accepts either direct `contents` or a nested
// `generateContentRequest` envelope (Google SDK shape).
const normalizeCountTokensPayload = (
  body: Record<string, unknown>,
): { readonly ok: true; readonly payload: GeminiGenerateContentPayload } | { readonly ok: false; readonly message: string } => {
  if (body.generateContentRequest != null) {
    if (!isJsonObject(body.generateContentRequest)) {
      return { ok: false, message: 'Gemini countTokens generateContentRequest must be an object.' };
    }
    if (body.generateContentRequest.contents != null && !Array.isArray(body.generateContentRequest.contents)) {
      return { ok: false, message: 'Gemini countTokens generateContentRequest.contents must be an array.' };
    }
    const request = body.generateContentRequest as unknown as GeminiGenerateContentPayload;
    return {
      ok: true,
      payload: request.contents == null ? { ...request, contents: [] } : request,
    };
  }
  if (body.contents != null && !Array.isArray(body.contents)) {
    return { ok: false, message: 'Gemini countTokens contents must be an array.' };
  }
  const shape = body as unknown as GeminiCountTokensPayload;
  return { ok: true, payload: { contents: shape.contents ?? [] } };
};

export const parseGeminiGenerateContentCountTokensStage = chatOperationFacts('geminiGenerateContentCountTokens').defineStage({
  name: 'parse:gemini-generate-content-count-tokens',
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
    if (actionInfo.action !== 'countTokens') {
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
      return localErrorResponse(geminiLocalProtocolError(400, 'Gemini countTokens request body must be an object.'), 'gemini');
    }

    const normalized = normalizeCountTokensPayload(parsed.value);
    if (!normalized.ok) {
      scope.services.dump?.error('gateway');
      return localErrorResponse(geminiLocalProtocolError(400, normalized.message), 'gemini');
    }

    scope.services.dump?.requestedModel(actionInfo.model);
    scope.services.dump?.setWantsStream(false);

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
      payload: normalized.payload,
    });
  },
});
