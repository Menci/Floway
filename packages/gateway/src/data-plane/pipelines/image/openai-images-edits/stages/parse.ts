import { gatewayOperationFacts } from '../../../common/facts.ts';
import { encodeUtf8, parseJsonBytes } from '../../../common/lib/body-reader.ts';
import { getHeader, type HttpHeaders, type HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import {
  isJsonMediaType,
  isJsonObject,
  isMultipartFormDataMediaType,
  type JsonObject,
  type MultipartFile,
} from '@floway-dev/protocols/common';
import type {
  OpenAIImageEditReference,
  OpenAIImagesEditsInput,
  OpenAIImagesEditsPayload,
} from '@floway-dev/protocols/openai-images';
import { isBase64ImageDataUrl } from '@floway-dev/upstream';

const toBodyBuffer = (bytes: Uint8Array): Uint8Array<ArrayBuffer> =>
  bytes.buffer instanceof ArrayBuffer
    ? (bytes as Uint8Array<ArrayBuffer>)
    : new Uint8Array(bytes);

const invalidRequestResponse = (message: string): HttpResponseFact => ({
  status: 400,
  headers: [['content-type', 'application/json']],
  body: encodeUtf8(JSON.stringify({ error: { message, type: 'api_error' } })),
  startedAt: performance.now(),
});

const parseImageEditSource = (value: unknown, path: string): OpenAIImagesEditsInput | string => {
  if (!isJsonObject(value)) {
    return `${path} must be an object.`;
  }
  const { image_url: imageUrl, file_id: fileId } = value;
  if (typeof imageUrl === 'string' && fileId === undefined) {
    const reference = value as OpenAIImageEditReference & { image_url: string };
    return isBase64ImageDataUrl(imageUrl)
      ? { type: 'inline', reference }
      : { type: 'reference', reference };
  }
  if (typeof fileId === 'string' && imageUrl === undefined) {
    return { type: 'reference', reference: value as OpenAIImageEditReference };
  }
  return `${path} must contain exactly one string field: image_url or file_id.`;
};

const parseJsonEditsPayload = (
  body: JsonObject,
): { readonly ok: true; readonly payload: OpenAIImagesEditsPayload } | { readonly ok: false; readonly message: string } => {
  if (!Array.isArray(body.images)) {
    return { ok: false, message: 'OpenAI Images Edits request body must include an images array.' };
  }
  const images: OpenAIImagesEditsInput[] = [];
  for (const [index, value] of body.images.entries()) {
    const source = parseImageEditSource(value, `OpenAI Images Edits images[${index}]`);
    if (typeof source === 'string') return { ok: false, message: source };
    images.push(source);
  }
  let mask: OpenAIImagesEditsInput | undefined;
  if (body.mask !== undefined) {
    const source = parseImageEditSource(body.mask, 'OpenAI Images Edits mask');
    if (typeof source === 'string') return { ok: false, message: source };
    mask = source;
  }
  const { model: _model, images: _images, mask: _mask, ...parameters } = body;
  return {
    ok: true,
    payload: {
      images,
      ...(mask === undefined ? {} : { mask }),
      parameters,
    },
  };
};

const fileToMultipartFile = async (file: File): Promise<MultipartFile> => ({
  name: file.name,
  mediaType: file.type || 'application/octet-stream',
  bytes: new Uint8Array(await file.arrayBuffer()),
});

export const openaiImagesEditsParseStage = gatewayOperationFacts<'openaiImagesEdits'>().defineStage({
  name: 'openai-images-edits:parse',
  through: {
    request: {
      needs: {
        'http.url': required<string>(),
        'http.method': required<string>(),
        'http.headers': required<HttpHeaders>(),
        'http.body': required<Uint8Array | null>(),
        'serve.startedAt': required<number>(),
      },
      provides: {
        requestedModel: required<string>(),
        payload: required<OpenAIImagesEditsPayload>(),
      },
      consumes: ['http.url', 'http.method', 'http.body', 'serve.startedAt'],
    },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
    },
  },
  execute: async (facts, scope) => {
    const invalid = (message: string) => {
      scope.services.dump?.error('gateway');
      return { http: invalidRequestResponse(message) };
    };

    const contentType = getHeader(facts['http.headers'], 'content-type');
    if (contentType === undefined) {
      return invalid('OpenAI Images Edits request body must use application/json or multipart/form-data.');
    }

    const bytes = facts['http.body'] ?? new Uint8Array(0);
    const {
      'http.url': _url,
      'http.method': _method,
      'http.body': _body,
      'serve.startedAt': _startedAt,
      ...rest
    } = facts;

    if (isJsonMediaType(contentType)) {
      const parsed = parseJsonBytes(bytes, { preserveRawNumbers: true });
      if (!parsed.ok) {
        return invalid('OpenAI Images Edits request body must be valid JSON.');
      }
      if (!isJsonObject(parsed.value)) {
        return invalid('OpenAI Images Edits request body must be an object.');
      }
      const { model } = parsed.value;
      if (typeof model !== 'string' || model.length === 0) {
        return invalid('OpenAI Images Edits request body must include a model string.');
      }
      const prepared = parseJsonEditsPayload(parsed.value);
      if (!prepared.ok) {
        return invalid(prepared.message);
      }

      scope.services.dump?.requestedModel(model);
      if (prepared.payload.parameters.stream === true) {
        scope.services.dump?.setWantsStream(true);
      }
      return await scope.next({
        ...rest,
        requestedModel: model,
        payload: prepared.payload,
      });
    }

    if (!isMultipartFormDataMediaType(contentType)) {
      return invalid('OpenAI Images Edits request body must use application/json or multipart/form-data.');
    }

    let form: FormData;
    try {
      form = await new Response(toBodyBuffer(bytes), { headers: { 'content-type': contentType } }).formData();
    } catch {
      return invalid('OpenAI Images Edits request body must be valid multipart/form-data.');
    }

    const model = form.get('model');
    if (typeof model !== 'string' || model.length === 0) {
      return invalid('OpenAI Images Edits request body must include a model field.');
    }

    const images: OpenAIImagesEditsInput[] = [];
    let mask: OpenAIImagesEditsInput | undefined;
    const parameters: JsonObject = {};

    for (const [name, value] of form.entries()) {
      if (name === 'model') continue;
      if (name === 'image' || name === 'image[]') {
        if (typeof value === 'string') {
          return invalid(`OpenAI Images Edits ${name} fields must be files.`);
        }
        images.push({ type: 'upload', file: await fileToMultipartFile(value) });
      } else if (name === 'mask') {
        if (typeof value === 'string') {
          return invalid('OpenAI Images Edits mask field must be a file.');
        }
        mask = { type: 'upload', file: await fileToMultipartFile(value) };
      } else {
        if (typeof value !== 'string') {
          return invalid(`OpenAI Images Edits ${name} field must be text.`);
        }
        parameters[name] = value;
      }
    }

    scope.services.dump?.requestedModel(model);
    if (parameters.stream === 'true') {
      scope.services.dump?.setWantsStream(true);
    }

    return await scope.next({
      ...rest,
      requestedModel: model,
      payload: {
        images,
        ...(mask === undefined ? {} : { mask }),
        parameters,
      },
    });
  },
});
