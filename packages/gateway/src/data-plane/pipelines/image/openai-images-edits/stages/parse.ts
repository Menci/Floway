import { gatewayFactsFor } from '../../../common/facts.ts';
import { jsonHttpResponse, localHttpHead, openaiErrorPayload } from '../../../common/lib/errors.ts';
import { multipartFile, readJsonModelFromBody, readMultipartRequestBody } from '../../../common/lib/parse-body.ts';
import { getHeader, type HttpHeaders, type HttpResponseFact } from '@floway-dev/http';
import { required, type Result } from '@floway-dev/pipeline';
import { isJsonMediaType, isJsonObject, isMultipartFormDataMediaType } from '@floway-dev/protocols/common';
import type { OpenAIImagesEditsInput, OpenAIImagesEditsPayload } from '@floway-dev/protocols/openai-images';
import { isBase64ImageDataUrl } from '@floway-dev/upstream';

type PreparedEdit = Result<{ readonly model: string; readonly payload: OpenAIImagesEditsPayload }, string>;

const invalid = (error: string): Result<never, string> => ({ ok: false, error });

const imageSource = (value: unknown, path: string): Result<OpenAIImagesEditsInput, string> => {
  if (!isJsonObject(value)) return invalid(`${path} must be an object.`);
  const { image_url: imageUrl, file_id: fileId, ...rest } = value;
  if (typeof imageUrl === 'string' && fileId === undefined) {
    const reference = { ...rest, image_url: imageUrl };
    return {
      ok: true,
      value: isBase64ImageDataUrl(imageUrl)
        ? { type: 'inline', reference }
        : { type: 'reference', reference },
    };
  }
  if (typeof fileId === 'string' && imageUrl === undefined) {
    return { ok: true, value: { type: 'reference', reference: { ...rest, file_id: fileId } } };
  }
  return invalid(`${path} must contain exactly one string field: image_url or file_id.`);
};

const prepareJsonEdit = (body: Uint8Array | null): PreparedEdit => {
  const parsed = readJsonModelFromBody(body, 'OpenAI Images Edits');
  if (!parsed.ok) return parsed;
  const { model, body: requestBody } = parsed.value;
  const { model: _model, images: values, mask: maskValue, ...parameters } = requestBody;
  if (!Array.isArray(values)) return invalid('OpenAI Images Edits request body must include an images array.');
  const images: OpenAIImagesEditsInput[] = [];
  for (const [index, value] of values.entries()) {
    const source = imageSource(value, `OpenAI Images Edits images[${index}]`);
    if (!source.ok) return source;
    images.push(source.value);
  }
  if (maskValue === undefined) return { ok: true, value: { model, payload: { images, parameters } } };
  const mask = imageSource(maskValue, 'OpenAI Images Edits mask');
  if (!mask.ok) return mask;
  return { ok: true, value: { model, payload: { images, mask: mask.value, parameters } } };
};

const prepareMultipartEdit = async (headers: HttpHeaders, body: Uint8Array | null): Promise<PreparedEdit> => {
  const parsed = await readMultipartRequestBody(headers, body, 'OpenAI Images Edits');
  if (!parsed.ok) return parsed;
  const form = parsed.value;
  const model = form.get('model');
  if (typeof model !== 'string' || model.length === 0) {
    return invalid('OpenAI Images Edits request body must include a model field.');
  }
  const images: OpenAIImagesEditsInput[] = [];
  let mask: OpenAIImagesEditsInput | undefined;
  const fields: [string, string][] = [];
  for (const [name, value] of form) {
    if (name === 'model') continue;
    if (name === 'image' || name === 'image[]') {
      if (typeof value === 'string') return invalid(`OpenAI Images Edits ${name} fields must be files.`);
      images.push({ type: 'upload', file: await multipartFile(value) });
    } else if (name === 'mask') {
      if (typeof value === 'string') return invalid('OpenAI Images Edits mask field must be a file.');
      mask = { type: 'upload', file: await multipartFile(value) };
    } else {
      if (typeof value !== 'string') return invalid(`OpenAI Images Edits ${name} field must be text.`);
      fields.push([name, value]);
    }
  }
  const parameters = Object.fromEntries(fields);
  return {
    ok: true,
    value: {
      model,
      payload: {
        images,
        ...(mask === undefined ? {} : { mask }),
        parameters,
      },
    },
  };
};

// https://github.com/openai/openai-openapi/blob/a3276900e58b8b2a92e0cb087cd2e6e005f58458/openapi.yaml#L12558-L12620
const prepareEdit = async (headers: HttpHeaders, body: Uint8Array | null): Promise<PreparedEdit> => {
  const header = getHeader(headers, 'content-type');
  const contentType = typeof header === 'string' ? header : undefined;
  if (isJsonMediaType(contentType)) return prepareJsonEdit(body);
  if (isMultipartFormDataMediaType(contentType)) return await prepareMultipartEdit(headers, body);
  return invalid('OpenAI Images Edits request body must use application/json or multipart/form-data.');
};

const { defineStage } = gatewayFactsFor<'openaiImagesEdits'>();

export const parseOpenAIImagesEdits = defineStage({
  name: 'openaiImagesEdits.parse',
  through: {
    request: {
      needs: {
        'http.url': required<string>(),
        'http.method': required<string>(),
        'http.headers': required<HttpHeaders>(),
        'http.body': required<Uint8Array | null>(),
      },
      provides: {
        requestedModel: required<string>(),
        payload: required<OpenAIImagesEditsPayload>(),
      },
      consumes: ['http.url', 'http.method', 'http.body'],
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
      ...rest
    } = facts;
    const parsed = await prepareEdit(rest['http.headers'], body);
    if (!parsed.ok) {
      scope.services.dump?.error('gateway');
      return { http: jsonHttpResponse(localHttpHead(400), openaiErrorPayload(parsed.error)) };
    }
    const { model, payload } = parsed.value;
    scope.services.dump?.requestedModel(model);
    return await scope.next({
      ...rest,
      requestedModel: model,
      payload,
    });
  },
});
