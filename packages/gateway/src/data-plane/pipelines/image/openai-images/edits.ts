import {
  createEncodeOpenAIImagesHttpStage,
  createOpenAIImagesStreamUsageAccumulator,
} from './encode-http.ts';
import { tokenUsageFromOpenAIImagesBody } from '../../../shared/telemetry/usage.ts';
import {
  buildUpstreamTargetsForOp,
  createDispatchUpstreamStage,
  createEnterHttpCoreStage,
  createFailoverStage,
  createMeteringStage,
  createResolveCandidatesStage,
  GATEWAY_CORE_REQUEST,
  GATEWAY_CORE_RESPONSE,
  gatewayCoreSpaces,
  gatewayHttpSpaces,
  HTTP_PIPELINE_REQUEST,
  HTTP_PIPELINE_RESPONSE,
  localApiError,
  openaiApiErrorBytes,
  usageEntryFromTokenUsage,
  type GatewayServices,
  type HttpPipelineRequest,
  type HttpPipelineResponse,
} from '../../common/index.ts';
import {
  compile,
  getHeader,
  required,
  type CompiledPipeline,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import { isJsonMediaType, isMultipartFormDataMediaType } from '@floway-dev/protocols/common';
import {
  isOpenAIImagesErrorEvent,
  type OpenAIImageEditReference,
} from '@floway-dev/protocols/openai-images';
import {
  isBase64ImageDataUrl,
  type HttpResponseHead,
  type OpenAIImagesEditsRequest,
  type OpenAIImagesEditsSource,
  type UploadedFile,
  type UpstreamOutcome,
  type UpstreamPlugin,
} from '@floway-dev/upstream';

const textDecoder = new TextDecoder();

export interface OpenAIImagesEditsSubRequestInput {
  'http.headers': HttpHeaders;
  modelId: string;
  payload: OpenAIImagesEditsRequest;
}

export interface OpenAIImagesEditsSubRequestOutput {
  http: HttpResponseHead | null;
  outcome: UpstreamOutcome<'openaiImagesEdits'>;
}

const toArrayBufferBytes = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => {
  if (bytes.buffer instanceof ArrayBuffer) {
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
};

const fileToUploadedFile = async (file: File): Promise<UploadedFile> => ({
  name: file.name,
  mediaType: file.type,
  bytes: new Uint8Array(await file.arrayBuffer()),
});

const openaiImageEditSource = (value: unknown, path: string): OpenAIImagesEditsSource | string => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return `${path} must be an object.`;
  }
  const reference = value as { image_url?: unknown; file_id?: unknown };
  const { image_url: imageUrl, file_id: fileId } = reference;
  if (typeof imageUrl === 'string' && fileId === undefined) {
    const imageReference = reference as OpenAIImageEditReference & { image_url: string };
    return isBase64ImageDataUrl(imageUrl)
      ? { type: 'inline', reference: imageReference }
      : { type: 'reference', reference: imageReference };
  }
  if (typeof fileId === 'string' && imageUrl === undefined) {
    return { type: 'reference', reference: reference as OpenAIImageEditReference };
  }
  return `${path} must contain exactly one string field: image_url or file_id.`;
};

type PreparedJsonEdits =
  | { readonly type: 'ok'; readonly model: string; readonly request: OpenAIImagesEditsRequest }
  | { readonly type: 'invalid'; readonly message: string };

const prepareJsonOpenAIImagesEdit = (bytes: Uint8Array): PreparedJsonEdits => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(textDecoder.decode(bytes)) as unknown;
  } catch {
    return { type: 'invalid', message: 'OpenAI Images Edits request body must be valid JSON.' };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { type: 'invalid', message: 'OpenAI Images Edits request body must be an object.' };
  }
  const body = parsed as Record<string, unknown>;
  if (typeof body.model !== 'string' || body.model.length === 0) {
    return { type: 'invalid', message: 'OpenAI Images Edits request body must include a model string.' };
  }
  if (!Array.isArray(body.images)) {
    return { type: 'invalid', message: 'OpenAI Images Edits request body must include an images array.' };
  }
  const images: OpenAIImagesEditsSource[] = [];
  for (const [index, value] of body.images.entries()) {
    const source = openaiImageEditSource(value, `OpenAI Images Edits images[${index}]`);
    if (typeof source === 'string') return { type: 'invalid', message: source };
    images.push(source);
  }
  let mask: OpenAIImagesEditsSource | undefined;
  if (body.mask !== undefined) {
    const source = openaiImageEditSource(body.mask, 'OpenAI Images Edits mask');
    if (typeof source === 'string') return { type: 'invalid', message: source };
    mask = source;
  }
  const { model, images: _images, mask: _mask, ...parameters } = body;
  return {
    type: 'ok',
    model,
    request: {
      images,
      ...(mask === undefined ? {} : { mask }),
      parameters,
    },
  };
};

// Parses multipart uploads into byte-valued UploadedFile records immediately at
// ingress so no File or Blob objects are carried across pipeline requests.
const prepareMultipartOpenAIImagesEdit = async (
  bytes: Uint8Array,
  contentType: string,
): Promise<PreparedJsonEdits> => {
  let form: FormData;
  try {
    form = await new Response(toArrayBufferBytes(bytes), {
      headers: { 'content-type': contentType },
    }).formData();
  } catch {
    return { type: 'invalid', message: 'OpenAI Images Edits request body must be valid multipart/form-data.' };
  }
  const model = form.get('model');
  if (typeof model !== 'string' || model.length === 0) {
    return { type: 'invalid', message: 'OpenAI Images Edits request body must include a model field.' };
  }
  const images: OpenAIImagesEditsSource[] = [];
  let mask: OpenAIImagesEditsSource | undefined;
  const parameters: Record<string, string> = {};
  for (const [name, value] of form.entries()) {
    if (name === 'model') continue;
    if (name === 'image' || name === 'image[]') {
      if (!(value instanceof File)) {
        return { type: 'invalid', message: `OpenAI Images Edits ${name} fields must be files.` };
      }
      images.push({ type: 'upload', file: await fileToUploadedFile(value) });
    } else if (name === 'mask') {
      if (!(value instanceof File)) {
        return { type: 'invalid', message: 'OpenAI Images Edits mask field must be a file.' };
      }
      mask = { type: 'upload', file: await fileToUploadedFile(value) };
    } else {
      if (typeof value !== 'string') {
        return { type: 'invalid', message: `OpenAI Images Edits ${name} field must be text.` };
      }
      parameters[name] = value;
    }
  }
  return {
    type: 'ok',
    model,
    request: {
      images,
      ...(mask === undefined ? {} : { mask }),
      parameters,
    },
  };
};

const parseOpenAIImagesEditsHttpStage = gatewayHttpSpaces.openaiImagesEdits.stage.step({
  name: 'openaiImagesEdits:parse-http',
  request: {
    needs: {
      'http.url': required,
      'http.method': required,
      'http.headers': required,
      'http.body': required,
    },
    consumes: ['http.url', 'http.method', 'http.body'],
    provides: {
      modelId: required,
      payload: required,
    },
  },
  shortCircuit: {
    'http.status': required,
    'http.headers': required,
    'http.body': required,
  },
  execute: async (req, scope) => {
    const { 'http.url': _url, 'http.method': _method, 'http.body': rawBody, ...rest } = req;
    const invalid = (message: string) => {
      scope.services.dump?.error('gateway');
      return {
        'http.status': 400,
        'http.headers': [['content-type', 'application/json']] as [string, string][],
        'http.body': openaiApiErrorBytes(message, 'api_error'),
      };
    };

    const contentType = getHeader(req['http.headers'], 'content-type');
    if (contentType === undefined) {
      return invalid('OpenAI Images Edits request body must use application/json or multipart/form-data.');
    }

    const bytes = rawBody ?? new Uint8Array(0);
    let prepared: PreparedJsonEdits;
    if (isJsonMediaType(contentType)) {
      prepared = prepareJsonOpenAIImagesEdit(bytes);
    } else if (isMultipartFormDataMediaType(contentType)) {
      prepared = await prepareMultipartOpenAIImagesEdit(bytes, contentType);
    } else {
      return invalid('OpenAI Images Edits request body must use application/json or multipart/form-data.');
    }

    if (prepared.type === 'invalid') {
      return invalid(prepared.message);
    }

    if (prepared.request.parameters.stream === true || prepared.request.parameters.stream === 'true') {
      scope.services.dump?.setWantsStream(true);
    }

    return await scope.next({
      ...rest,
      modelId: prepared.model,
      payload: prepared.request,
    });
  },
});

const encodeOpenAIImagesEditsHttpStage = createEncodeOpenAIImagesHttpStage('openaiImagesEdits', {
  name: 'openaiImagesEdits:encode-http',
});

const createEditsCorePipeline = (
  name: string,
  plugins: readonly UpstreamPlugin[],
) =>
  gatewayCoreSpaces.openaiImagesEdits.compose(name, {
    request: GATEWAY_CORE_REQUEST,
    response: GATEWAY_CORE_RESPONSE,
    stages: [
      createResolveCandidatesStage('openaiImagesEdits', {
        name: 'openaiImagesEdits:resolve-candidates',
        kind: 'image',
        supports: candidate => candidate.model.endpoints.openaiImagesEdits !== undefined,
        missingModelError: modelId =>
          localApiError(404, `Model ${modelId} is not available on any configured upstream.`),
        unsupportedModelError: modelId =>
          localApiError(400, `Model ${modelId} does not support the /images/edits endpoint.`),
      }),
      createFailoverStage('openaiImagesEdits', { name: 'openaiImagesEdits:failover' }),
      createMeteringStage('openaiImagesEdits', {
        name: 'openaiImagesEdits:metering',
        operation: 'image_edit',
        isInBandError: item => isOpenAIImagesErrorEvent(item.event),
        usage: {
          extractFromResult: (result, ctx) => [
            usageEntryFromTokenUsage(ctx.identity, tokenUsageFromOpenAIImagesBody(result)),
          ],
          createStreamAccumulator: createOpenAIImagesStreamUsageAccumulator,
        },
      }),
      createDispatchUpstreamStage('openaiImagesEdits', {
        name: 'openaiImagesEdits:dispatch-upstream',
        billable: true,
      }).to(buildUpstreamTargetsForOp(plugins, 'openaiImagesEdits')),
    ],
  });

export const createOpenAIImagesEditsSubRequestEntry = (
  plugins: readonly UpstreamPlugin[],
): CompiledPipeline<OpenAIImagesEditsSubRequestInput, OpenAIImagesEditsSubRequestOutput, GatewayServices> =>
  compile(createEditsCorePipeline('gateway:openai-images-edits:sub-request', plugins));

export const createOpenAIImagesEditsEntry = (
  plugins: readonly UpstreamPlugin[],
): CompiledPipeline<HttpPipelineRequest, HttpPipelineResponse, GatewayServices> => {
  const core = createEditsCorePipeline('gateway:openai-images-edits:core', plugins);
  return compile(gatewayHttpSpaces.openaiImagesEdits.compose('gateway:openai-images-edits', {
    request: HTTP_PIPELINE_REQUEST,
    response: HTTP_PIPELINE_RESPONSE,
    stages: [
      parseOpenAIImagesEditsHttpStage,
      encodeOpenAIImagesEditsHttpStage,
      createEnterHttpCoreStage('openaiImagesEdits').to({ core }),
    ],
  }));
};
