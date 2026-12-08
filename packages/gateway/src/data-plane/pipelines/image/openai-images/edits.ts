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
  openaiApiErrorPayload,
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
  type Result,
} from '@floway-dev/pipeline';
import {
  isJsonMediaType,
  isJsonObject,
  isMultipartFormDataMediaType,
} from '@floway-dev/protocols/common';
import {
  isOpenAIImagesErrorEvent,
  type OpenAIImageEditReference,
} from '@floway-dev/protocols/openai-images';
import {
  isBase64ImageDataUrl,
  type HttpRequestBody,
  type HttpResponseHead,
  type OpenAIImagesEditsRequest,
  type OpenAIImagesEditsSource,
  type ProtocolError,
  type UpstreamPlugin,
  type UpstreamProtocolResponse,
} from '@floway-dev/upstream';

export interface OpenAIImagesEditsSubRequestInput {
  'http.headers': HttpHeaders;
  modelId: string;
  payload: OpenAIImagesEditsRequest;
}

export interface OpenAIImagesEditsSubRequestOutput {
  'http.head': HttpResponseHead | null;
  response: Result<UpstreamProtocolResponse<'openaiImagesEdits'>, ProtocolError>;
}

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

const prepareJsonOpenAIImagesEdit = (rawBody: HttpRequestBody): PreparedJsonEdits => {
  if (rawBody.kind !== 'json') {
    return { type: 'invalid', message: 'OpenAI Images Edits request body must be valid JSON.' };
  }
  if (!isJsonObject(rawBody.value)) {
    return { type: 'invalid', message: 'OpenAI Images Edits request body must be an object.' };
  }
  const body = rawBody.value;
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

const prepareMultipartOpenAIImagesEdit = (
  rawBody: HttpRequestBody,
): PreparedJsonEdits => {
  if (rawBody.kind !== 'multipart') {
    return { type: 'invalid', message: 'OpenAI Images Edits request body must be valid multipart/form-data.' };
  }
  const modelPart = rawBody.parts.find(part => part.name === 'model');
  if (modelPart === undefined || typeof modelPart.value !== 'string' || modelPart.value.length === 0) {
    return { type: 'invalid', message: 'OpenAI Images Edits request body must include a model field.' };
  }
  const model = modelPart.value;
  const images: OpenAIImagesEditsSource[] = [];
  let mask: OpenAIImagesEditsSource | undefined;
  const parameters: Record<string, string> = {};
  for (const { name, value } of rawBody.parts) {
    if (name === 'model') continue;
    if (name === 'image' || name === 'image[]') {
      if (typeof value === 'string') {
        return { type: 'invalid', message: `OpenAI Images Edits ${name} fields must be files.` };
      }
      images.push({ type: 'upload', file: value });
    } else if (name === 'mask') {
      if (typeof value === 'string') {
        return { type: 'invalid', message: 'OpenAI Images Edits mask field must be a file.' };
      }
      mask = { type: 'upload', file: value };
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
    'http.head': required,
    'http.body': required,
  },
  execute: async (req, scope) => {
    const { 'http.url': _url, 'http.method': _method, 'http.body': rawBody, ...rest } = req;
    const invalid = (message: string) => {
      scope.services.dump?.error('gateway');
      return {
        'http.head': {
          status: 400,
          headers: [['content-type', 'application/json']] as [string, string][],
        },
        'http.body': { kind: 'json' as const, value: openaiApiErrorPayload(message, 'api_error') },
      };
    };

    const contentType = getHeader(req['http.headers'], 'content-type');
    if (contentType === undefined) {
      return invalid('OpenAI Images Edits request body must use application/json or multipart/form-data.');
    }

    let prepared: PreparedJsonEdits;
    if (isJsonMediaType(contentType)) {
      prepared = prepareJsonOpenAIImagesEdit(rawBody);
    } else if (isMultipartFormDataMediaType(contentType)) {
      prepared = prepareMultipartOpenAIImagesEdit(rawBody);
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
