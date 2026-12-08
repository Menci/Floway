import { geminiGenerateContentRpcErrorPayload } from './encode-http.ts';
import { gatewayHttpSpaces } from '../../common/index.ts';
import { required } from '@floway-dev/pipeline';
import { isJsonObject } from '@floway-dev/protocols/common';
import type {
  GeminiCountTokensPayload,
  GeminiGenerateContentPayload,
} from '@floway-dev/protocols/gemini-generate-content';
import type { HttpRequestBody } from '@floway-dev/upstream';

export interface GeminiModelAction {
  readonly model: string;
  readonly action: string;
}

export type ParsedGeminiModelAction =
  | { readonly ok: true; readonly value: GeminiModelAction }
  | { readonly ok: false; readonly status: number; readonly message: string };

// The Gemini generateContent wire API encodes both the model id and the action
// in one path segment (e.g. `/v1beta/models/gemini-2.5-pro:streamGenerateContent`,
// tolerating a leading `models/` prefix as Google SDKs send it).
export const parseGeminiGenerateContentUrl = (urlString: string): ParsedGeminiModelAction => {
  let pathname: string;
  try {
    pathname = new URL(urlString, 'http://localhost').pathname;
  } catch {
    return { ok: false, status: 404, message: 'Missing Gemini model action.' };
  }

  const marker = '/models/';
  const markerIndex = pathname.indexOf(marker);
  if (markerIndex < 0) {
    return { ok: false, status: 404, message: 'Missing Gemini model action.' };
  }

  const rawSegment = pathname.slice(markerIndex + marker.length);
  if (rawSegment.length === 0) {
    return { ok: false, status: 404, message: 'Missing Gemini model action.' };
  }

  let modelAction: string;
  try {
    modelAction = decodeURIComponent(rawSegment);
  } catch {
    modelAction = rawSegment;
  }

  const separator = modelAction.lastIndexOf(':');
  if (separator <= 0 || separator === modelAction.length - 1) {
    return { ok: false, status: 404, message: `Unknown Gemini model action: ${modelAction}` };
  }

  const model = modelAction.slice(0, separator).replace(/^models\//, '');
  if (model.length === 0) {
    return { ok: false, status: 404, message: `Unknown Gemini model action: ${modelAction}` };
  }

  return {
    ok: true,
    value: {
      model,
      action: modelAction.slice(separator + 1),
    },
  };
};

const parseJsonObjectBody = (
  rawBody: HttpRequestBody,
): { readonly ok: true; readonly value: Record<string, unknown> }
  | { readonly ok: false; readonly message: string } => {
  if (rawBody.kind !== 'json') {
    return { ok: false, message: 'Gemini generateContent request body must be valid JSON.' };
  }
  if (!isJsonObject(rawBody.value)) {
    return { ok: false, message: 'Gemini generateContent request body must be a JSON object.' };
  }
  return { ok: true, value: rawBody.value };
};

// `:countTokens` can carry either `contents` directly or a nested
// `generateContentRequest` envelope (Google's SDK shape).
const extractCountTokensPayload = (body: Record<string, unknown>): GeminiGenerateContentPayload => {
  const shape = body as unknown as GeminiCountTokensPayload;
  if (shape.generateContentRequest !== undefined) return shape.generateContentRequest;
  return { contents: shape.contents ?? [] };
};

export const parseGeminiGenerateContentHttpStage = gatewayHttpSpaces.geminiGenerateContent.stage.step({
  name: 'gemini-generate-content:parse-http',
  request: {
    needs: {
      'http.url': required,
      'http.method': required,
      'http.body': required,
    },
    consumes: ['http.url', 'http.method', 'http.body'],
    provides: {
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
      'http.url': url,
      'http.method': _method,
      'http.body': rawBody,
      ...rest
    } = req;

    const actionParsed = parseGeminiGenerateContentUrl(url);
    if (!actionParsed.ok) {
      scope.services.dump?.error('gateway');
      const errorPayload = geminiGenerateContentRpcErrorPayload(actionParsed.status, actionParsed.message);
      return {
        'http.head': {
          status: errorPayload.error.code,
          headers: [['content-type', 'application/json']],
        },
        'http.body': { kind: 'json', value: errorPayload },
      };
    }

    const { model, action } = actionParsed.value;
    if (action !== 'generateContent' && action !== 'streamGenerateContent') {
      scope.services.dump?.error('gateway');
      const errorPayload = geminiGenerateContentRpcErrorPayload(404, `Unknown Gemini model action: ${action}`);
      return {
        'http.head': {
          status: errorPayload.error.code,
          headers: [['content-type', 'application/json']],
        },
        'http.body': { kind: 'json', value: errorPayload },
      };
    }

    const bodyParsed = parseJsonObjectBody(rawBody);
    if (!bodyParsed.ok) {
      scope.services.dump?.error('gateway');
      const errorPayload = geminiGenerateContentRpcErrorPayload(400, bodyParsed.message);
      return {
        'http.head': {
          status: errorPayload.error.code,
          headers: [['content-type', 'application/json']],
        },
        'http.body': { kind: 'json', value: errorPayload },
      };
    }

    return await scope.next({
      ...rest,
      delivery: { stream: action === 'streamGenerateContent' },
      modelId: model,
      payload: bodyParsed.value as unknown as GeminiGenerateContentPayload,
    });
  },
});

export const parseGeminiCountTokensHttpStage = gatewayHttpSpaces.geminiGenerateContentCountTokens.stage.step({
  name: 'gemini-generate-content:count-tokens:parse-http',
  request: {
    needs: {
      'http.url': required,
      'http.method': required,
      'http.body': required,
    },
    consumes: ['http.url', 'http.method', 'http.body'],
    provides: {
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
      'http.url': url,
      'http.method': _method,
      'http.body': rawBody,
      ...rest
    } = req;

    const actionParsed = parseGeminiGenerateContentUrl(url);
    if (!actionParsed.ok) {
      scope.services.dump?.error('gateway');
      const errorPayload = geminiGenerateContentRpcErrorPayload(actionParsed.status, actionParsed.message);
      return {
        'http.head': {
          status: errorPayload.error.code,
          headers: [['content-type', 'application/json']],
        },
        'http.body': { kind: 'json', value: errorPayload },
      };
    }

    const { model, action } = actionParsed.value;
    if (action !== 'countTokens') {
      scope.services.dump?.error('gateway');
      const errorPayload = geminiGenerateContentRpcErrorPayload(404, `Unknown Gemini model action: ${action}`);
      return {
        'http.head': {
          status: errorPayload.error.code,
          headers: [['content-type', 'application/json']],
        },
        'http.body': { kind: 'json', value: errorPayload },
      };
    }

    const bodyParsed = parseJsonObjectBody(rawBody);
    if (!bodyParsed.ok) {
      scope.services.dump?.error('gateway');
      const errorPayload = geminiGenerateContentRpcErrorPayload(400, bodyParsed.message);
      return {
        'http.head': {
          status: errorPayload.error.code,
          headers: [['content-type', 'application/json']],
        },
        'http.body': { kind: 'json', value: errorPayload },
      };
    }

    return await scope.next({
      ...rest,
      modelId: model,
      payload: extractCountTokensPayload(bodyParsed.value),
    });
  },
});
