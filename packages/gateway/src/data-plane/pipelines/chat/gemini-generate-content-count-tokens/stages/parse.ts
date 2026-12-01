import { parseGeminiModelActionPathname } from '../../../../http/routes-table.ts';
import { gatewayOperationFacts } from '../../../common/facts.ts';
import { parseJsonBytes } from '../../../common/lib/body-reader.ts';
import { renderProtocolError } from '../../../common/lib/errors.ts';
import { geminiLocalProtocolError } from '../../common/lib/protocol-errors.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import { isJsonObject } from '@floway-dev/protocols/common';
import type {
  GeminiCountTokensPayload,
  GeminiGenerateContentPayload,
} from '@floway-dev/protocols/gemini-generate-content';
import type { ProtocolError } from '@floway-dev/upstream';

const localErrorResponse = (error: ProtocolError): { readonly http: HttpResponseFact } => {
  const rendered = renderProtocolError(error, null, 'gemini');
  return {
    http: {
      status: rendered.status,
      headers: rendered.headers,
      body: rendered.body,
      startedAt: performance.now(),
    },
  };
};

// `:countTokens` accepts either direct `contents` or a nested
// `generateContentRequest` envelope (Google SDK shape).
const normalizeCountTokensPayload = (
  body: Record<string, unknown>,
): { readonly ok: true; readonly payload: GeminiGenerateContentPayload } | { readonly ok: false; readonly message: string } => {
  if (body.generateContentRequest !== undefined) {
    if (!isJsonObject(body.generateContentRequest)) {
      return { ok: false, message: 'Gemini countTokens generateContentRequest must be an object.' };
    }
    if (body.generateContentRequest.contents !== undefined && !Array.isArray(body.generateContentRequest.contents)) {
      return { ok: false, message: 'Gemini countTokens generateContentRequest.contents must be an array.' };
    }
    const request = body.generateContentRequest as unknown as GeminiGenerateContentPayload;
    return {
      ok: true,
      payload: request.contents === undefined ? { ...request, contents: [] } : request,
    };
  }
  if (body.contents !== undefined && !Array.isArray(body.contents)) {
    return { ok: false, message: 'Gemini countTokens contents must be an array.' };
  }
  const shape = body as unknown as GeminiCountTokensPayload;
  return { ok: true, payload: { contents: shape.contents ?? [] } };
};

export const parseGeminiGenerateContentCountTokensStage = gatewayOperationFacts<'geminiGenerateContentCountTokens'>().defineStage({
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
      return localErrorResponse(geminiLocalProtocolError(404, 'Missing Gemini model action.'));
    }
    if (actionInfo.kind === 'invalid') {
      scope.services.dump?.error('gateway');
      return localErrorResponse(geminiLocalProtocolError(404, `Unknown Gemini model action: ${actionInfo.raw}`));
    }
    if (actionInfo.action !== 'countTokens') {
      scope.services.dump?.error('gateway');
      return localErrorResponse(geminiLocalProtocolError(404, `Unknown Gemini model action: ${actionInfo.action}`));
    }

    const parsed = parseJsonBytes(facts['http.body'] ?? new Uint8Array(0), { preserveRawNumbers: true });
    if (!parsed.ok) {
      scope.services.dump?.error('gateway');
      return localErrorResponse(geminiLocalProtocolError(400, `Invalid JSON request body: ${parsed.message}`));
    }
    if (!isJsonObject(parsed.value)) {
      scope.services.dump?.error('gateway');
      return localErrorResponse(geminiLocalProtocolError(400, 'Gemini countTokens request body must be an object.'));
    }

    const normalized = normalizeCountTokensPayload(parsed.value);
    if (!normalized.ok) {
      scope.services.dump?.error('gateway');
      return localErrorResponse(geminiLocalProtocolError(400, normalized.message));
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
