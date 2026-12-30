import type { IRErrorPayload } from '../../ir/output/error.ts';
import { openaiChatCompletionsErrorFromIR } from '../../protocols/openai-chat-completions/as-source/error.ts';
import {
  openaiChatCompletionsErrorFromEvent,
  readOpenAIChatCompletionsErrorBody,
} from '../../protocols/openai-chat-completions/as-target/error.ts';
import { TranslateInputException } from '../../shared/input-error.ts';
import {
  mimeToOutputFormat,
  outputFormatToMime,
  parsePixelDimensions,
  type CanonicalGeneratedImage,
  type CanonicalImageRequest,
  type CanonicalImageSize,
  type CanonicalImageUsage,
  type ImageBackground,
  type ImageIRRecord,
  type ImageOperation,
  type ImageOutputFormat,
  type ImageResponseFormat,
} from '../canonical.ts';
import { isJsonObject, readFiniteJsonNumber, readSafeJsonInteger } from '@floway-dev/json-shared';
import {
  doneFrame,
  eventFrame,
  type OpenAIErrorBodyEx,
  type ProtocolFrame,
  type UploadedFile,
} from '@floway-dev/protocols/common';
import {
  isOpenAIImagesCompletedEvent,
  isOpenAIImagesErrorEvent,
  isOpenAIImagesPartialImageEvent,
  type OpenAIImagesEditsRequest,
  type OpenAIImagesGenerationsPayload,
  type OpenAIImagesResultEx,
  type OpenAIImagesStreamEvent,
  type OpenAIImagesUsageEx,
} from '@floway-dev/protocols/openai-images';

const OPENAI_STANDARD_SIZES = new Set(['1024x1024', '1536x1024', '1024x1536']);

export interface OpenAIImagesResponseEcho {
  readonly background?: 'transparent' | 'opaque';
  readonly outputFormat?: ImageOutputFormat;
  readonly size?: string;
  readonly quality?: string;
}

export interface ParsedOpenAIImagesRequest {
  readonly request: CanonicalImageRequest;
  readonly prompt: string;
  readonly stream: boolean;
  readonly echo: OpenAIImagesResponseEcho;
}

const openAIStandardSizeForDimensions = (
  width: number,
  height: number,
): '1024x1024' | '1536x1024' | '1024x1536' => {
  if (width === height) return '1024x1024';
  return width > height ? '1536x1024' : '1024x1536';
};

const parseOptionalString = (raw: unknown, field: string): string | undefined => {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') {
    throw new TranslateInputException(`${field} must be a string.`, { param: field });
  }
  return raw;
};

const parseOptionalInteger = (
  raw: unknown,
  field: string,
  allowString: boolean,
): number | undefined => {
  if (raw === undefined) return undefined;
  const parsedNumber = readSafeJsonInteger(raw);
  if (parsedNumber !== undefined) return parsedNumber;
  if (allowString && typeof raw === 'string' && /^-?\d+$/.test(raw.trim())) {
    const parsed = Number(raw.trim());
    if (Number.isSafeInteger(parsed)) return parsed;
  }
  throw new TranslateInputException(`${field} must be an integer.`, { param: field });
};

const parseOptionalBoolean = (
  raw: unknown,
  field: string,
  allowString: boolean,
): boolean | undefined => {
  if (raw === undefined) return undefined;
  if (typeof raw === 'boolean') return raw;
  if (allowString && typeof raw === 'string') {
    const normalized = raw.trim().toLowerCase();
    if (normalized === 'true') return true;
    if (normalized === 'false') return false;
  }
  throw new TranslateInputException(`${field} must be a boolean.`, { param: field });
};

const parseBackground = (raw: string): ImageBackground => {
  switch (raw.trim().toLowerCase()) {
  case 'auto': return 'auto';
  case 'transparent': return 'transparent';
  case 'opaque': return 'opaque';
  default:
    throw new TranslateInputException(
      `Unsupported background '${raw}'. Expected 'auto', 'transparent', or 'opaque'.`,
      { param: 'background' },
    );
  }
};

const parseOutputFormat = (raw: string): ImageOutputFormat => {
  const fromMime = mimeToOutputFormat(raw);
  if (fromMime !== undefined) return fromMime;
  switch (raw.trim().toLowerCase()) {
  case 'png':
    return 'png';
  case 'jpeg':
  case 'jpg':
    return 'jpeg';
  case 'webp':
    return 'webp';
  default:
    throw new TranslateInputException(
      `Unsupported output_format '${raw}'. Expected 'png', 'jpeg', or 'webp'.`,
      { param: 'output_format' },
    );
  }
};

const readOpenAIParams = (
  operation: ImageOperation,
  params: Readonly<Record<string, unknown>>,
  options: { readonly hasMask: boolean; readonly allowStringCoercion: boolean },
): ParsedOpenAIImagesRequest => {
  const { hasMask, allowStringCoercion } = options;
  const prompt = parseOptionalString(params.prompt, 'prompt')?.trim() ?? '';
  if (prompt.length === 0) {
    throw new TranslateInputException('prompt must be a non-empty string.', { param: 'prompt' });
  }

  const n = parseOptionalInteger(params.n, 'n', allowStringCoercion);
  if (n !== undefined && n < 1) {
    throw new TranslateInputException('n must be a positive integer.', { param: 'n' });
  }

  const responseFormatRaw = parseOptionalString(params.response_format, 'response_format');
  let responseFormat: ImageResponseFormat | undefined;
  if (responseFormatRaw !== undefined) {
    const normalized = responseFormatRaw.trim().toLowerCase();
    if (normalized !== 'b64_json' && normalized !== 'url') {
      throw new TranslateInputException(
        `Unsupported response_format '${responseFormatRaw}'.`,
        { param: 'response_format' },
      );
    }
    responseFormat = normalized;
  }

  const stream = parseOptionalBoolean(params.stream, 'stream', allowStringCoercion) ?? false;

  const sizeRaw = parseOptionalString(params.size, 'size');
  let size: CanonicalImageSize | undefined;
  let echoSize: string | undefined;
  if (sizeRaw !== undefined) {
    const trimmed = sizeRaw.trim();
    if (trimmed.length > 0 && trimmed.toLowerCase() !== 'auto') {
      const dims = parsePixelDimensions(trimmed);
      if (dims === null) {
        throw new TranslateInputException(
          `Unsupported image size '${sizeRaw}'. Expected 'auto' or '<width>x<height>'.`,
          { param: 'size' },
        );
      }
      size = { raw: trimmed, ...dims };
      echoSize = trimmed;
    } else if (trimmed.toLowerCase() === 'auto') {
      size = 'auto';
    }
  }

  const backgroundRaw = parseOptionalString(params.background, 'background');
  const background = backgroundRaw !== undefined ? parseBackground(backgroundRaw) : undefined;

  const outputFormatRaw = parseOptionalString(params.output_format, 'output_format');
  const outputFormat = outputFormatRaw !== undefined ? parseOutputFormat(outputFormatRaw) : undefined;

  const outputCompression = parseOptionalInteger(params.output_compression, 'output_compression', allowStringCoercion);
  if (outputCompression !== undefined && (outputCompression < 0 || outputCompression > 100)) {
    throw new TranslateInputException(
      'output_compression must be an integer between 0 and 100.',
      { param: 'output_compression' },
    );
  }

  const qualityRaw = parseOptionalString(params.quality, 'quality');
  const quality = qualityRaw !== undefined && qualityRaw.trim().toLowerCase() !== 'auto'
    ? qualityRaw.trim()
    : undefined;

  const echoBackground = background === 'transparent' || background === 'opaque' ? background : undefined;

  return {
    request: {
      operation,
      ...(hasMask ? { hasMask: true } : {}),
      n: n ?? 1,
      ...(size !== undefined ? { size } : {}),
      ...(background !== undefined ? { background } : {}),
      ...(outputFormat !== undefined ? { outputFormat } : {}),
      ...(outputCompression !== undefined ? { outputCompression } : {}),
      ...(responseFormat !== undefined ? { responseFormat } : {}),
    },
    prompt,
    stream,
    echo: {
      ...(echoBackground !== undefined ? { background: echoBackground } : {}),
      ...(outputFormat !== undefined ? { outputFormat } : {}),
      ...(echoSize !== undefined ? { size: echoSize } : {}),
      ...(quality !== undefined ? { quality } : {}),
    },
  };
};

export const readOpenAIImagesGenerationsRequest = (
  payload: OpenAIImagesGenerationsPayload,
): ParsedOpenAIImagesRequest => readOpenAIParams('generate', payload, { hasMask: false, allowStringCoercion: false });

export const readOpenAIImagesEditsRequest = (
  request: OpenAIImagesEditsRequest,
): ParsedOpenAIImagesRequest => {
  if (request.images.length === 0) {
    throw new TranslateInputException('Image edits require at least one input image.', { param: 'image' });
  }
  return readOpenAIParams('edit', request.parameters, {
    hasMask: request.mask !== undefined,
    allowStringCoercion: true,
  });
};

const resolveOpenAISizeFromCanonical = (request: CanonicalImageRequest): string | undefined => {
  if (request.size !== undefined) {
    if (request.size === 'auto') return 'auto';
    if (OPENAI_STANDARD_SIZES.has(request.size.raw)) return request.size.raw;
    return openAIStandardSizeForDimensions(request.size.width, request.size.height);
  }
  if (request.aspectRatio !== undefined) {
    return openAIStandardSizeForDimensions(request.aspectRatio.width, request.aspectRatio.height);
  }
  return undefined;
};

const sharedOpenAIImageParameters = (
  request: CanonicalImageRequest,
  prompt: string,
): OpenAIImagesGenerationsPayload => {
  const size = resolveOpenAISizeFromCanonical(request);
  const outputCompression = request.outputCompression !== undefined
    && (request.outputFormat === 'jpeg' || request.outputFormat === 'webp')
    ? request.outputCompression
    : undefined;

  return {
    prompt,
    n: request.n,
    ...(size !== undefined ? { size } : {}),
    ...(request.background !== undefined ? { background: request.background } : {}),
    ...(request.outputFormat !== undefined ? { output_format: request.outputFormat } : {}),
    ...(outputCompression !== undefined ? { output_compression: outputCompression } : {}),
  };
};

export const writeOpenAIImagesGenerationsPayload = (
  request: CanonicalImageRequest,
  prompt: string,
): OpenAIImagesGenerationsPayload => sharedOpenAIImageParameters(request, prompt);

export const writeOpenAIImagesEditsRequest = (
  request: CanonicalImageRequest,
  prompt: string,
  uploadedImages: readonly UploadedFile[],
): OpenAIImagesEditsRequest => ({
  images: uploadedImages.map(file => ({ type: 'upload' as const, file })),
  parameters: sharedOpenAIImageParameters(request, prompt),
});

const canonicalUsageFromOpenAI = (
  usage: OpenAIImagesUsageEx | undefined,
): CanonicalImageUsage | undefined => {
  if (usage === undefined) return undefined;
  const inputTokens = readFiniteJsonNumber(usage.input_tokens);
  const outputTokens = readFiniteJsonNumber(usage.output_tokens);
  const totalTokens = readFiniteJsonNumber(usage.total_tokens);
  const inputTextTokens = readFiniteJsonNumber(usage.input_tokens_details?.text_tokens);
  const inputImageTokens = readFiniteJsonNumber(usage.input_tokens_details?.image_tokens);
  const outputTextTokens = readFiniteJsonNumber(usage.output_tokens_details?.text_tokens);
  const outputImageTokens = readFiniteJsonNumber(usage.output_tokens_details?.image_tokens);
  const out: CanonicalImageUsage = {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(inputTextTokens !== undefined ? { inputTextTokens } : {}),
    ...(inputImageTokens !== undefined ? { inputImageTokens } : {}),
    ...(outputTextTokens !== undefined ? { outputTextTokens } : {}),
    ...(outputImageTokens !== undefined ? { outputImageTokens } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
};

// Adapts a scalar OpenAI Images JSON response into canonical stream frames so
// scalar and streaming OpenAI Images targets share one event translation path.
// Returns `null` when the scalar payload carried no inline `b64_json` image so
// callers can fail synchronously (502 + failover) before emitting headers.
export const openAIImagesResultToProtocolFrames = (
  result: OpenAIImagesResultEx,
  operation: ImageOperation,
): readonly ProtocolFrame<OpenAIImagesStreamEvent>[] | null => {
  const items = Array.isArray(result.data) ? result.data : [];
  const b64Images = items
    .map(item => item.b64_json)
    .filter((value): value is string => typeof value === 'string' && value.length > 0);
  if (b64Images.length === 0) return null;

  const type = operation === 'edit' ? 'image_edit.completed' : 'image_generation.completed';
  const frames: ProtocolFrame<OpenAIImagesStreamEvent>[] = b64Images.map((b64, index) => eventFrame<OpenAIImagesStreamEvent>({
    type,
    b64_json: b64,
    created_at: result.created,
    ...(result.background !== undefined ? { background: result.background } : {}),
    ...(result.output_format !== undefined ? { output_format: result.output_format } : {}),
    ...(result.size !== undefined ? { size: result.size } : {}),
    ...(result.quality !== undefined ? { quality: result.quality } : {}),
    ...(index === b64Images.length - 1 && result.usage !== undefined ? { usage: result.usage } : {}),
  }));
  frames.push(doneFrame());
  return frames;
};

export const readOpenAIImagesEvents = async function* (
  frames: AsyncIterable<ProtocolFrame<OpenAIImagesStreamEvent>>,
): AsyncGenerator<ImageIRRecord> {
  let sawImage = false;
  let usage: CanonicalImageUsage | undefined;

  for await (const frame of frames) {
    if (frame.type === 'done') break;
    const event = frame.event;
    if (isOpenAIImagesErrorEvent(event)) {
      yield { type: 'error', error: openaiChatCompletionsErrorFromEvent(event) };
      return;
    }
    if (isOpenAIImagesPartialImageEvent(event)) {
      if (typeof event.b64_json === 'string' && event.b64_json.length > 0) {
        yield {
          type: 'partial-image',
          index: readSafeJsonInteger(event.partial_image_index) ?? 0,
          image: {
            mimeType: outputFormatToMime(typeof event.output_format === 'string' ? event.output_format : undefined),
            b64Json: event.b64_json,
          },
        };
      }
      continue;
    }
    if (isOpenAIImagesCompletedEvent(event)) {
      if (typeof event.b64_json === 'string' && event.b64_json.length > 0) {
        sawImage = true;
        yield {
          type: 'image',
          image: {
            mimeType: outputFormatToMime(typeof event.output_format === 'string' ? event.output_format : undefined),
            b64Json: event.b64_json,
          },
        };
      }
      if (isJsonObject(event.usage)) {
        const parsedUsage = canonicalUsageFromOpenAI(event.usage as OpenAIImagesUsageEx);
        if (parsedUsage !== undefined) usage = parsedUsage;
      }
    }
  }

  if (!sawImage) {
    yield {
      type: 'error',
      status: 502,
      error: {
        message: 'Image upstream stream ended without a completed image.',
        type: 'server_error',
        code: 'bad_gateway',
      },
    };
    return;
  }

  if (usage !== undefined) {
    yield { type: 'usage', usage };
  }
};

const openAIUsageFromCanonical = (
  usage: CanonicalImageUsage | undefined,
): OpenAIImagesUsageEx | undefined => {
  if (usage === undefined) return undefined;
  const hasInputDetails = usage.inputTextTokens !== undefined || usage.inputImageTokens !== undefined;
  const hasOutputDetails = usage.outputTextTokens !== undefined || usage.outputImageTokens !== undefined;
  const out: OpenAIImagesUsageEx = {
    ...(usage.inputTokens !== undefined ? { input_tokens: usage.inputTokens } : {}),
    ...(usage.outputTokens !== undefined ? { output_tokens: usage.outputTokens } : {}),
    ...(usage.totalTokens !== undefined ? { total_tokens: usage.totalTokens } : {}),
    ...(hasInputDetails
      ? {
          input_tokens_details: {
            text_tokens: usage.inputTextTokens ?? 0,
            image_tokens: usage.inputImageTokens ?? 0,
          },
        }
      : {}),
    ...(hasOutputDetails
      ? {
          output_tokens_details: {
            text_tokens: usage.outputTextTokens ?? 0,
            image_tokens: usage.outputImageTokens ?? 0,
          },
        }
      : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
};

export const writeOpenAIImagesEvents = async function* (
  records: AsyncIterable<ImageIRRecord>,
  options: {
    readonly operation: ImageOperation;
    readonly echo?: OpenAIImagesResponseEcho;
    readonly created?: number;
  },
): AsyncGenerator<ProtocolFrame<OpenAIImagesStreamEvent>> {
  const { operation, echo = {} } = options;
  const created = options.created ?? Math.floor(Date.now() / 1000);
  const partialType = operation === 'edit' ? 'image_edit.partial_image' : 'image_generation.partial_image';
  const completedType = operation === 'edit' ? 'image_edit.completed' : 'image_generation.completed';
  const images: CanonicalGeneratedImage[] = [];
  let usage: CanonicalImageUsage | undefined;

  for await (const record of records) {
    switch (record.type) {
    case 'partial-image': {
      const outputFormat = mimeToOutputFormat(record.image.mimeType) ?? echo.outputFormat;
      yield eventFrame<OpenAIImagesStreamEvent>({
        type: partialType,
        partial_image_index: record.index,
        b64_json: record.image.b64Json,
        created_at: created,
        ...(echo.background !== undefined ? { background: echo.background } : {}),
        ...(outputFormat !== undefined ? { output_format: outputFormat } : {}),
        ...(echo.size !== undefined ? { size: echo.size } : {}),
        ...(echo.quality !== undefined ? { quality: echo.quality } : {}),
      });
      break;
    }
    case 'image':
      images.push(record.image);
      break;
    case 'usage':
      usage = record.usage;
      break;
    case 'error':
      yield eventFrame<OpenAIImagesStreamEvent>({
        type: 'error',
        error: openaiChatCompletionsErrorFromIR(record.error),
      });
      yield doneFrame();
      return;
    }
  }

  if (images.length === 0) {
    yield eventFrame<OpenAIImagesStreamEvent>({
      type: 'error',
      error: openaiChatCompletionsErrorFromIR({
        message: 'Translated image result did not contain inline image data.',
        type: 'server_error',
        code: 'bad_gateway',
      }),
    });
    yield doneFrame();
    return;
  }

  const wireUsage = openAIUsageFromCanonical(usage);
  for (const [index, image] of images.entries()) {
    const outputFormat = mimeToOutputFormat(image.mimeType) ?? echo.outputFormat;
    yield eventFrame<OpenAIImagesStreamEvent>({
      type: completedType,
      b64_json: image.b64Json,
      created_at: created,
      ...(echo.background !== undefined ? { background: echo.background } : {}),
      ...(outputFormat !== undefined ? { output_format: outputFormat } : {}),
      ...(echo.size !== undefined ? { size: echo.size } : {}),
      ...(echo.quality !== undefined ? { quality: echo.quality } : {}),
      ...(index === images.length - 1 && wireUsage !== undefined ? { usage: wireUsage } : {}),
    });
  }
  yield doneFrame();
};

export const readOpenAIImagesError = (body: unknown): IRErrorPayload | undefined =>
  readOpenAIChatCompletionsErrorBody(body);

export const writeOpenAIImagesError = (
  error: IRErrorPayload,
  status: number,
): { readonly status: number; readonly body: OpenAIErrorBodyEx } => ({
  status,
  body: { error: openaiChatCompletionsErrorFromIR(error) },
});
