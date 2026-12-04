import {
  geminiGenerateContentFacts,
  geminiGenerateContentRpcErrorPayload,
} from './encode-http.ts';
import type {
  GatewayOpFactSpace,
  GatewayOpRequestFacts,
  GatewayOpResponseFacts,
  GatewayServices,
} from '../../common/index.ts';
import {
  required,
  type Stage,
} from '@floway-dev/pipeline';
import { isJsonObject } from '@floway-dev/protocols/common';
import type {
  GeminiCountTokensPayload,
  GeminiGenerateContentPayload,
} from '@floway-dev/protocols/gemini-generate-content';
import { encodeJsonBody } from '@floway-dev/upstream';

const textDecoder = new TextDecoder();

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
  rawBody: Uint8Array | null,
): { readonly ok: true; readonly value: Record<string, unknown> }
  | { readonly ok: false; readonly message: string } => {
  if (rawBody === null || rawBody.byteLength === 0) {
    return { ok: false, message: 'Gemini generateContent request body must be valid JSON.' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(textDecoder.decode(rawBody)) as unknown;
  } catch {
    return { ok: false, message: 'Gemini generateContent request body must be valid JSON.' };
  }
  if (!isJsonObject(parsed)) {
    return { ok: false, message: 'Gemini generateContent request body must be a JSON object.' };
  }
  return { ok: true, value: parsed };
};

// `:countTokens` can carry either `contents` directly or a nested
// `generateContentRequest` envelope (Google's SDK shape).
const extractCountTokensPayload = (body: Record<string, unknown>): GeminiGenerateContentPayload => {
  const shape = body as unknown as GeminiCountTokensPayload;
  if (shape.generateContentRequest !== undefined) return shape.generateContentRequest;
  return { contents: shape.contents ?? [] };
};

export const parseGeminiGenerateContentHttpStage = geminiGenerateContentFacts.defineStage({
  name: 'gemini-generate-content:parse-http',
  through: {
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
  },
  return: {
    'http.status': required,
    'http.headers': required,
    'http.body': required,
  },
  execute: async (facts, scope) => {
    const {
      'http.url': url,
      'http.method': _method,
      'http.body': rawBody,
      ...rest
    } = facts;

    const actionParsed = parseGeminiGenerateContentUrl(url);
    if (!actionParsed.ok) {
      scope.services.dump?.error('gateway');
      const errorPayload = geminiGenerateContentRpcErrorPayload(actionParsed.status, actionParsed.message);
      return {
        'http.status': errorPayload.error.code,
        'http.headers': [['content-type', 'application/json']],
        'http.body': encodeJsonBody(errorPayload),
      };
    }

    const { model, action } = actionParsed.value;
    if (action !== 'generateContent' && action !== 'streamGenerateContent') {
      scope.services.dump?.error('gateway');
      const errorPayload = geminiGenerateContentRpcErrorPayload(404, `Unknown Gemini model action: ${action}`);
      return {
        'http.status': errorPayload.error.code,
        'http.headers': [['content-type', 'application/json']],
        'http.body': encodeJsonBody(errorPayload),
      };
    }

    const bodyParsed = parseJsonObjectBody(rawBody);
    if (!bodyParsed.ok) {
      scope.services.dump?.error('gateway');
      const errorPayload = geminiGenerateContentRpcErrorPayload(400, bodyParsed.message);
      return {
        'http.status': errorPayload.error.code,
        'http.headers': [['content-type', 'application/json']],
        'http.body': encodeJsonBody(errorPayload),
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

export const createParseGeminiCountTokensHttpStage = (
  space: GatewayOpFactSpace<'geminiGenerateContentCountTokens'>,
): Stage<
  GatewayOpRequestFacts<'geminiGenerateContentCountTokens'>,
  GatewayOpResponseFacts<'geminiGenerateContentCountTokens'>,
  GatewayServices,
  'through'
> =>
  space.defineStage({
    name: 'gemini-generate-content:count-tokens:parse-http',
    through: {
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
    },
    return: {
      'http.status': required,
      'http.headers': required,
      'http.body': required,
    },
    execute: async (facts, scope) => {
      const {
        'http.url': url,
        'http.method': _method,
        'http.body': rawBody,
        ...rest
      } = facts;

      const actionParsed = parseGeminiGenerateContentUrl(url);
      if (!actionParsed.ok) {
        scope.services.dump?.error('gateway');
        const errorPayload = geminiGenerateContentRpcErrorPayload(actionParsed.status, actionParsed.message);
        return {
          'http.status': errorPayload.error.code,
          'http.headers': [['content-type', 'application/json']],
          'http.body': encodeJsonBody(errorPayload),
        };
      }

      const { model, action } = actionParsed.value;
      if (action !== 'countTokens') {
        scope.services.dump?.error('gateway');
        const errorPayload = geminiGenerateContentRpcErrorPayload(404, `Unknown Gemini model action: ${action}`);
        return {
          'http.status': errorPayload.error.code,
          'http.headers': [['content-type', 'application/json']],
          'http.body': encodeJsonBody(errorPayload),
        };
      }

      const bodyParsed = parseJsonObjectBody(rawBody);
      if (!bodyParsed.ok) {
        scope.services.dump?.error('gateway');
        const errorPayload = geminiGenerateContentRpcErrorPayload(400, bodyParsed.message);
        return {
          'http.status': errorPayload.error.code,
          'http.headers': [['content-type', 'application/json']],
          'http.body': encodeJsonBody(errorPayload),
        };
      }

      return await scope.next({
        ...rest,
        modelId: model,
        payload: extractCountTokensPayload(bodyParsed.value),
      });
    },
  });
