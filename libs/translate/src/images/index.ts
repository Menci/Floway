import type { IRErrorPayload } from '../ir/output/error.ts';
import { geminiGenerateContentErrorFromIR } from '../protocols/gemini-generate-content/as-source/error.ts';
import {
  geminiGenerateContentErrorFromEvent,
  readGeminiGenerateContentErrorBody,
} from '../protocols/gemini-generate-content/as-target/error.ts';
import { openaiChatCompletionsErrorFromIR } from '../protocols/openai-chat-completions/as-source/error.ts';
import {
  openaiChatCompletionsErrorFromEvent,
  readOpenAIChatCompletionsErrorBody,
} from '../protocols/openai-chat-completions/as-target/error.ts';
import { TranslateInputException } from '../shared/input-error.ts';
import type { ApiErrorTranslator, TranslateInputError, TranslateTrip } from '../types.ts';
import { isJsonObject, readFiniteJsonNumber, readSafeJsonInteger, type TextValue } from '@floway-dev/json-shared';
import {
  doneFrame,
  eventFrame,
  googleRpcHttpStatusCode,
  isImageMediaType,
  mediaTypeEssence,
  type ProtocolFrame,
  type UploadedFile,
} from '@floway-dev/protocols/common';
import {
  createGeminiGenerateContentEventAccumulator,
  geminiGenerateContentPartKind,
  isGeminiGenerateContentErrorEvent,
  type GeminiGenerateContentImageConfig,
  type GeminiGenerateContentImageOutputOptions,
  type GeminiGenerateContentModalityTokenCount,
  type GeminiGenerateContentPart,
  type GeminiGenerateContentPayload,
  type GeminiGenerateContentStreamEvent,
  type GeminiGenerateContentUsageMetadata,
} from '@floway-dev/protocols/gemini-generate-content';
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

export type ImageOperation = 'generate' | 'edit';
export type ImageBackground = 'auto' | 'transparent' | 'opaque';
export type ImageOutputFormat = 'png' | 'jpeg' | 'webp';
export type ImageResponseFormat = 'b64_json' | 'url';

export interface CanonicalInlineImage {
  readonly mimeType: string;
  readonly data: TextValue;
}

export interface CanonicalImageDimensions {
  readonly width: number;
  readonly height: number;
}

export type CanonicalImageSize = 'auto' | ({ readonly raw: string } & CanonicalImageDimensions);

export interface CanonicalImageAspectRatio extends CanonicalImageDimensions {
  readonly label: string;
}

export interface CanonicalImageRequest {
  readonly operation: ImageOperation;
  readonly hasMask?: boolean;
  readonly n: number;
  readonly size?: CanonicalImageSize;
  readonly aspectRatio?: CanonicalImageAspectRatio;
  readonly background?: ImageBackground;
  readonly outputFormat?: ImageOutputFormat;
  readonly outputCompression?: number;
  readonly responseFormat?: ImageResponseFormat;
}

interface CanonicalImageUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly totalTokens?: number;
  readonly inputTextTokens?: number;
  readonly inputImageTokens?: number;
  readonly outputTextTokens?: number;
  readonly outputImageTokens?: number;
}

interface CanonicalGeneratedImage {
  readonly mimeType: string;
  readonly b64Json: string;
}

type ImageIRRecord =
  | { readonly type: 'partial-image'; readonly index: number; readonly image: CanonicalGeneratedImage }
  | { readonly type: 'image'; readonly image: CanonicalGeneratedImage }
  | { readonly type: 'usage'; readonly usage: CanonicalImageUsage }
  | { readonly type: 'error'; readonly error: IRErrorPayload; readonly status?: number };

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

export interface ParsedGeminiGenerateContentImageRequest {
  readonly request: CanonicalImageRequest;
  readonly promptSegments: readonly TextValue[];
  readonly inputImages: readonly CanonicalInlineImage[];
}

const captureInputError = <T>(fn: () => T): { readonly type: 'ok'; readonly value: T } | TranslateInputError => {
  try {
    return { type: 'ok', value: fn() };
  } catch (error) {
    if (error instanceof TranslateInputException) return error.failure;
    throw error;
  }
};

const outputFormatToMime = (format: string | undefined): string => {
  const lower = format?.toLowerCase();
  return lower === 'jpeg' || lower === 'jpg' ? 'image/jpeg' : lower === 'webp' ? 'image/webp' : 'image/png';
};

const mimeToOutputFormat = (mimeType: string | undefined): ImageOutputFormat | undefined => {
  if (mimeType === undefined) return undefined;
  const essence = mediaTypeEssence(mimeType);
  if (essence === 'image/png' || essence === 'image/x-png') return 'png';
  if (essence === 'image/jpeg' || essence === 'image/jpg' || essence === 'image/pjpeg') return 'jpeg';
  return essence === 'image/webp' ? 'webp' : undefined;
};

const parsePair = (raw: string, pattern: RegExp): CanonicalImageDimensions | null => {
  const match = pattern.exec(raw.trim());
  if (match === null) return null;
  const width = Number(match[1]);
  const height = Number(match[2]);
  return Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0 ? { width, height } : null;
};

// https://github.com/googleapis/js-genai/blob/6637766b46492c185db94cbf760124cd921a780c/src/types.ts#L3208-L3218
const GEMINI_ASPECT_RATIOS = [
  ['1:1', 1], ['3:2', 1.5], ['2:3', 2 / 3], ['4:3', 4 / 3], ['3:4', 0.75],
  ['5:4', 1.25], ['4:5', 0.8], ['16:9', 16 / 9], ['9:16', 9 / 16], ['21:9', 21 / 9],
] as const;

const GEMINI_SYMBOLIC_SIZES = new Set([
  'IMAGE_SIZE_UNSPECIFIED', 'IMAGE_SIZE_FIVE_TWELVE', 'IMAGE_SIZE_ONE_K', 'IMAGE_SIZE_TWO_K', 'IMAGE_SIZE_FOUR_K',
  '512', '512PX', '0.5K', '1K', '2K', '4K', '8K',
]);

const GEMINI_NAMED_RATIOS: Readonly<Record<string, string>> = {
  ASPECT_RATIO_ONE_BY_ONE: '1:1', ASPECT_RATIO_TWO_BY_THREE: '2:3', ASPECT_RATIO_THREE_BY_TWO: '3:2',
  ASPECT_RATIO_THREE_BY_FOUR: '3:4', ASPECT_RATIO_FOUR_BY_THREE: '4:3', ASPECT_RATIO_FOUR_BY_FIVE: '4:5',
  ASPECT_RATIO_FIVE_BY_FOUR: '5:4', ASPECT_RATIO_NINE_BY_SIXTEEN: '9:16', ASPECT_RATIO_SIXTEEN_BY_NINE: '16:9',
  ASPECT_RATIO_TWENTY_ONE_BY_NINE: '21:9', ASPECT_RATIO_ONE_BY_EIGHT: '1:8', ASPECT_RATIO_EIGHT_BY_ONE: '8:1',
  ASPECT_RATIO_ONE_BY_FOUR: '1:4', ASPECT_RATIO_FOUR_BY_ONE: '4:1',
};

// https://ai.google.dev/api/generate-content#FinishReason
const GEMINI_POLICY_REFUSALS = new Set([
  'SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'IMAGE_SAFETY', 'IMAGE_PROHIBITED_CONTENT', 'IMAGE_RECITATION',
]);

const OPENAI_STANDARD_SIZES = new Set(['1024x1024', '1536x1024', '1024x1536']);

const closestGeminiRatio = (width: number, height: number): string => {
  const target = width / height;
  let best: string = GEMINI_ASPECT_RATIOS[0][0];
  let bestDist = Infinity;
  for (const [label, ratio] of GEMINI_ASPECT_RATIOS) {
    const dist = Math.abs(Math.log(target / ratio));
    if (dist < bestDist) { best = label; bestDist = dist; }
  }
  return best;
};

const readGeminiImageRequest = (payload: GeminiGenerateContentPayload<TextValue>): ParsedGeminiGenerateContentImageRequest => {
  if ((payload.tools?.length ?? 0) > 0) {
    throw new TranslateInputException('Image generation targets do not support Gemini tools.', { param: 'tools' });
  }
  const imageConfig = payload.generationConfig?.imageConfig;
  const responseImage = payload.generationConfig?.responseFormat?.image;

  let size: CanonicalImageSize | undefined;
  const rawSize = imageConfig?.imageSize ?? responseImage?.imageSize;
  if (rawSize !== undefined && rawSize.trim() !== '') {
    const trimmed = rawSize.trim();
    if (trimmed.toLowerCase() === 'auto') size = 'auto';
    else {
      const dims = parsePair(trimmed, /^(\d+)x(\d+)$/i);
      if (dims !== null) size = { raw: trimmed, ...dims };
      else if (!GEMINI_SYMBOLIC_SIZES.has(trimmed.toUpperCase())) {
        throw new TranslateInputException(`Unsupported generationConfig.imageConfig.imageSize '${rawSize}'.`, { param: 'generationConfig.imageConfig.imageSize' });
      }
    }
  }

  let aspectRatio: CanonicalImageAspectRatio | undefined;
  const rawRatio = imageConfig?.aspectRatio ?? responseImage?.aspectRatio;
  if (rawRatio !== undefined && rawRatio.trim() !== '') {
    const trimmed = rawRatio.trim();
    const upper = trimmed.toUpperCase();
    if (upper !== 'ASPECT_RATIO_UNSPECIFIED') {
      const label = GEMINI_NAMED_RATIOS[upper] ?? trimmed.replace(/^ASPECT_RATIO_/i, '').replace('_', ':');
      const dims = parsePair(label, /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/);
      if (dims === null) {
        throw new TranslateInputException(`Unsupported generationConfig.imageConfig.aspectRatio '${rawRatio}'.`, { param: 'generationConfig.imageConfig.aspectRatio' });
      }
      aspectRatio = { label, ...dims };
    }
  }

  // https://github.com/googleapis/js-genai/blob/6637766b46492c185db94cbf760124cd921a780c/src/types.ts#L1464-L1481
  let background: ImageBackground | undefined;
  if (imageConfig?.background !== undefined) {
    const upper = imageConfig.background.toUpperCase();
    if (upper === 'BACKGROUND_UNSPECIFIED' || upper === 'AUTO') background = 'auto';
    else if (upper === 'TRANSPARENT' || upper === 'OPAQUE') background = upper.toLowerCase() as ImageBackground;
    else throw new TranslateInputException(`Unsupported generationConfig.imageConfig.background '${imageConfig.background}'.`, { param: 'generationConfig.imageConfig.background' });
  }

  const outOpts = imageConfig?.imageOutputOptions;
  const rawMime = outOpts?.mimeType ?? responseImage?.mimeType;
  let outputFormat: ImageOutputFormat | undefined;
  if (rawMime !== undefined) {
    const norm = rawMime.trim().toLowerCase();
    outputFormat = mimeToOutputFormat(rawMime)
      ?? (norm === 'image_png' ? 'png' : norm === 'image_jpeg' ? 'jpeg' : norm === 'image_webp' ? 'webp' : undefined);
    if (outputFormat === undefined) {
      throw new TranslateInputException(`Unsupported Gemini image output mimeType '${rawMime}'.`, { param: 'generationConfig.imageConfig.imageOutputOptions.mimeType' });
    }
  }

  let outputCompression: number | undefined;
  if (outOpts?.compressionQuality !== undefined) {
    const q = readSafeJsonInteger(outOpts.compressionQuality);
    if (q === undefined || q < 0 || q > 100) {
      throw new TranslateInputException(
        'generationConfig.imageConfig.imageOutputOptions.compressionQuality must be an integer between 0 and 100.',
        { param: 'generationConfig.imageConfig.imageOutputOptions.compressionQuality' },
      );
    }
    outputCompression = q;
  }

  const rawCount = payload.generationConfig?.candidateCount;
  const candidateCount = readSafeJsonInteger(rawCount);
  if (rawCount !== undefined && (candidateCount === undefined || candidateCount < 1)) {
    throw new TranslateInputException('generationConfig.candidateCount must be a positive integer.', { param: 'generationConfig.candidateCount' });
  }

  const partKind = (part: GeminiGenerateContentPart<TextValue>, param: string) => {
    try {
      return geminiGenerateContentPartKind(part);
    } catch (error) {
      throw new TranslateInputException(error instanceof Error ? error.message : String(error), { param });
    }
  };

  const promptSegments: TextValue[] = [];
  const inputImages: CanonicalInlineImage[] = [];

  for (const part of payload.systemInstruction?.parts ?? []) {
    const kind = partKind(part, 'systemInstruction');
    if (kind === null || part.thought === true) continue;
    if (kind !== 'text') {
      throw new TranslateInputException(`Image generation targets do not support '${kind}' parts in systemInstruction.`, { param: 'systemInstruction' });
    }
    promptSegments.push(part.text!);
  }

  for (const content of payload.contents ?? []) {
    const isModel = content.role === 'model';
    for (const part of content.parts ?? []) {
      const kind = partKind(part, 'contents');
      if (kind === null || part.thought === true) continue;
      if (kind === 'text') {
        if (!isModel) promptSegments.push(part.text!);
      } else if (kind === 'inline_data') {
        const essence = mediaTypeEssence(part.inlineData!.mimeType);
        if (essence === null || !isImageMediaType(essence)) {
          throw new TranslateInputException(`Unsupported non-image inlineData MIME type '${part.inlineData!.mimeType}' for image generation.`, { param: 'contents' });
        }
        inputImages.push({ mimeType: essence, data: part.inlineData!.data });
      } else {
        throw new TranslateInputException(`Image generation targets do not support '${kind}' parts.`, { param: 'contents' });
      }
    }
  }

  return {
    request: {
      operation: inputImages.length > 0 ? 'edit' : 'generate',
      n: candidateCount ?? 1,
      ...(size === undefined ? {} : { size }),
      ...(aspectRatio === undefined ? {} : { aspectRatio }),
      ...(background === undefined ? {} : { background }),
      ...(outputFormat === undefined ? {} : { outputFormat }),
      ...(outputCompression === undefined ? {} : { outputCompression }),
    },
    promptSegments,
    inputImages,
  };
};

const assertGeminiCompatible = (request: CanonicalImageRequest): void => {
  if (request.hasMask === true) throw new TranslateInputException('Gemini image targets do not support image edit masks.', { param: 'mask' });
  if (request.n > 1) throw new TranslateInputException(`Gemini image targets support n = 1 only; received n = ${request.n}.`, { param: 'n' });
  if (request.responseFormat === 'url') throw new TranslateInputException("Gemini image targets do not support response_format 'url'; use 'b64_json'.", { param: 'response_format' });
};

const writeGeminiImagePayload = (
  request: CanonicalImageRequest,
  prompt: string,
  resolvedImages: readonly CanonicalInlineImage[],
): GeminiGenerateContentPayload<TextValue> => {
  assertGeminiCompatible(request);
  const trimmedPrompt = prompt.trim();
  if (trimmedPrompt.length === 0) throw new TranslateInputException('prompt must be a non-empty string.', { param: 'prompt' });
  if (request.operation === 'edit' && resolvedImages.length === 0) {
    throw new TranslateInputException('Image edits require at least one input image.', { param: 'image' });
  }
  const aspectRatio = request.aspectRatio?.label
    ?? (request.size !== undefined && request.size !== 'auto' ? closestGeminiRatio(request.size.width, request.size.height) : undefined);
  const imageOutputOptions: GeminiGenerateContentImageOutputOptions = {
    ...(request.outputFormat === undefined ? {} : { mimeType: outputFormatToMime(request.outputFormat) }),
    ...(request.outputCompression === undefined ? {} : { compressionQuality: request.outputCompression }),
  };
  const imageConfig: GeminiGenerateContentImageConfig = {
    ...(aspectRatio === undefined ? {} : { aspectRatio }),
    ...(request.background === undefined ? {} : { background: request.background.toUpperCase() as 'AUTO' | 'TRANSPARENT' | 'OPAQUE' }),
    ...(Object.keys(imageOutputOptions).length > 0 ? { imageOutputOptions } : {}),
  };
  return {
    contents: [{
      role: 'user',
      parts: [...resolvedImages.map(img => ({ inlineData: { mimeType: img.mimeType, data: img.data } })), { text: trimmedPrompt }],
    }],
    generationConfig: {
      responseModalities: ['IMAGE'],
      ...(Object.keys(imageConfig).length > 0 ? { imageConfig } : {}),
    },
  };
};

const readOpenAIParams = (
  operation: ImageOperation,
  params: Readonly<Record<string, unknown>>,
  hasMask: boolean,
  allowStringCoercion: boolean,
): ParsedOpenAIImagesRequest => {
  const optStr = (key: string): string | undefined => {
    const raw = params[key];
    if (raw === undefined) return undefined;
    if (typeof raw !== 'string') throw new TranslateInputException(`${key} must be a string.`, { param: key });
    return raw;
  };
  const optInt = (key: string): number | undefined => {
    const raw = params[key];
    if (raw === undefined) return undefined;
    const n = readSafeJsonInteger(raw);
    if (n !== undefined) return n;
    if (allowStringCoercion && typeof raw === 'string' && /^-?\d+$/.test(raw.trim())) {
      const parsed = Number(raw.trim());
      if (Number.isSafeInteger(parsed)) return parsed;
    }
    throw new TranslateInputException(`${key} must be an integer.`, { param: key });
  };

  const prompt = optStr('prompt')?.trim() ?? '';
  if (prompt.length === 0) throw new TranslateInputException('prompt must be a non-empty string.', { param: 'prompt' });

  const n = optInt('n');
  if (n !== undefined && n < 1) throw new TranslateInputException('n must be a positive integer.', { param: 'n' });

  const rfRaw = optStr('response_format');
  let responseFormat: ImageResponseFormat | undefined;
  if (rfRaw !== undefined) {
    const norm = rfRaw.trim().toLowerCase();
    if (norm !== 'b64_json' && norm !== 'url') throw new TranslateInputException(`Unsupported response_format '${rfRaw}'.`, { param: 'response_format' });
    responseFormat = norm;
  }

  let stream = false;
  if (params.stream !== undefined) {
    if (typeof params.stream === 'boolean') stream = params.stream;
    else if (allowStringCoercion && typeof params.stream === 'string' && /^(true|false)$/i.test(params.stream.trim())) {
      stream = params.stream.trim().toLowerCase() === 'true';
    } else throw new TranslateInputException('stream must be a boolean.', { param: 'stream' });
  }

  const sizeRaw = optStr('size');
  let size: CanonicalImageSize | undefined;
  let echoSize: string | undefined;
  if (sizeRaw !== undefined) {
    const trimmed = sizeRaw.trim();
    if (trimmed.toLowerCase() === 'auto') size = 'auto';
    else if (trimmed.length > 0) {
      const dims = parsePair(trimmed, /^(\d+)x(\d+)$/i);
      if (dims === null) throw new TranslateInputException(`Unsupported image size '${sizeRaw}'. Expected 'auto' or '<width>x<height>'.`, { param: 'size' });
      size = { raw: trimmed, ...dims };
      echoSize = trimmed;
    }
  }

  const bgRaw = optStr('background');
  let background: ImageBackground | undefined;
  if (bgRaw !== undefined) {
    const norm = bgRaw.trim().toLowerCase();
    if (norm !== 'auto' && norm !== 'transparent' && norm !== 'opaque') {
      throw new TranslateInputException(`Unsupported background '${bgRaw}'. Expected 'auto', 'transparent', or 'opaque'.`, { param: 'background' });
    }
    background = norm;
  }

  const ofRaw = optStr('output_format');
  let outputFormat: ImageOutputFormat | undefined;
  if (ofRaw !== undefined) {
    const norm = ofRaw.trim().toLowerCase();
    outputFormat = mimeToOutputFormat(ofRaw) ?? (norm === 'png' || norm === 'webp' ? norm : norm === 'jpeg' || norm === 'jpg' ? 'jpeg' : undefined);
    if (outputFormat === undefined) {
      throw new TranslateInputException(`Unsupported output_format '${ofRaw}'. Expected 'png', 'jpeg', or 'webp'.`, { param: 'output_format' });
    }
  }

  const outputCompression = optInt('output_compression');
  if (outputCompression !== undefined && (outputCompression < 0 || outputCompression > 100)) {
    throw new TranslateInputException('output_compression must be an integer between 0 and 100.', { param: 'output_compression' });
  }

  const qRaw = optStr('quality');
  const quality = qRaw !== undefined && qRaw.trim().toLowerCase() !== 'auto' ? qRaw.trim() : undefined;

  return {
    request: {
      operation,
      ...(hasMask ? { hasMask: true } : {}),
      n: n ?? 1,
      ...(size === undefined ? {} : { size }),
      ...(background === undefined ? {} : { background }),
      ...(outputFormat === undefined ? {} : { outputFormat }),
      ...(outputCompression === undefined ? {} : { outputCompression }),
      ...(responseFormat === undefined ? {} : { responseFormat }),
    },
    prompt,
    stream,
    echo: {
      ...(background === 'transparent' || background === 'opaque' ? { background } : {}),
      ...(outputFormat === undefined ? {} : { outputFormat }),
      ...(echoSize === undefined ? {} : { size: echoSize }),
      ...(quality === undefined ? {} : { quality }),
    },
  };
};

const writeOpenAIParams = (request: CanonicalImageRequest, prompt: string): OpenAIImagesGenerationsPayload => {
  const stdSize = (w: number, h: number) => w === h ? '1024x1024' : w > h ? '1536x1024' : '1024x1536';
  const size = request.size !== undefined
    ? (request.size === 'auto' ? 'auto' : OPENAI_STANDARD_SIZES.has(request.size.raw) ? request.size.raw : stdSize(request.size.width, request.size.height))
    : request.aspectRatio !== undefined ? stdSize(request.aspectRatio.width, request.aspectRatio.height) : undefined;
  const outputCompression = request.outputCompression !== undefined && (request.outputFormat === 'jpeg' || request.outputFormat === 'webp')
    ? request.outputCompression
    : undefined;
  return {
    prompt,
    n: request.n,
    ...(size === undefined ? {} : { size }),
    ...(request.background === undefined ? {} : { background: request.background }),
    ...(request.outputFormat === undefined ? {} : { output_format: request.outputFormat }),
    ...(outputCompression === undefined ? {} : { output_compression: outputCompression }),
  };
};

const readGeminiImageEvents = async function* (
  frames: AsyncIterable<ProtocolFrame<GeminiGenerateContentStreamEvent>>,
): AsyncGenerator<ImageIRRecord> {
  const accumulator = createGeminiGenerateContentEventAccumulator();
  for await (const frame of frames) {
    if (frame.type === 'done') break;
    if (isGeminiGenerateContentErrorEvent(frame.event)) {
      yield { type: 'error', error: geminiGenerateContentErrorFromEvent(frame.event), status: googleRpcHttpStatusCode(frame.event.error.code) };
      return;
    }
    accumulator.accept(frame.event);
  }
  const response = accumulator.result();
  const images: CanonicalGeneratedImage[] = [];
  const textParts: string[] = [];
  const finishReasons: string[] = [];

  for (const candidate of response.candidates ?? []) {
    if (typeof candidate.finishReason === 'string' && candidate.finishReason.length > 0) finishReasons.push(candidate.finishReason);
    for (const part of candidate.content?.parts ?? []) {
      if (part.thought === true) continue;
      if (part.inlineData !== undefined) {
        const essence = mediaTypeEssence(part.inlineData.mimeType);
        if (essence !== null && isImageMediaType(essence) && typeof part.inlineData.data === 'string' && part.inlineData.data.length > 0) {
          images.push({ mimeType: essence, b64Json: part.inlineData.data });
        }
      } else if (typeof part.text === 'string' && part.text.trim().length > 0) {
        textParts.push(part.text.trim());
      }
    }
  }

  if (images.length === 0) {
    const blockReason = typeof response.promptFeedback?.blockReason === 'string' && response.promptFeedback.blockReason.length > 0
      ? response.promptFeedback.blockReason
      : undefined;
    const details = [
      ...(blockReason === undefined ? [] : [`blockReason=${blockReason}`]),
      ...(finishReasons.length === 0 ? [] : [`finishReason=${finishReasons.join(',')}`]),
      ...(textParts.length === 0 ? [] : [`text=${JSON.stringify(textParts.join(' ').slice(0, 200))}`]),
    ];
    const suffix = details.length > 0 ? ` (${details.join('; ')})` : '';
    const isPolicy = blockReason !== undefined || finishReasons.some(r => GEMINI_POLICY_REFUSALS.has(r));
    yield {
      type: 'error',
      status: isPolicy ? 400 : 502,
      error: isPolicy
        ? { message: `Gemini upstream refused image generation due to content policy${suffix}.`, type: 'invalid_request_error', code: 'content_policy_violation' }
        : { message: `Gemini upstream did not return an image${suffix}.`, type: 'server_error', code: 'bad_gateway' },
    };
    return;
  }

  for (const image of images) yield { type: 'image', image };

  const u = response.usageMetadata;
  if (u !== undefined) {
    const prompt = readFiniteJsonNumber(u.promptTokenCount);
    const toolPrompt = readFiniteJsonNumber(u.toolUsePromptTokenCount);
    const cands = readFiniteJsonNumber(u.candidatesTokenCount);
    const thoughts = readFiniteJsonNumber(u.thoughtsTokenCount);
    const total = readFiniteJsonNumber(u.totalTokenCount);
    const hasIn = prompt !== undefined || toolPrompt !== undefined;
    const hasOut = cands !== undefined || thoughts !== undefined;
    if (hasIn || hasOut || total !== undefined) {
      const inputTokens = (prompt ?? 0) + (toolPrompt ?? 0);
      const candTokens = cands ?? 0;
      const outputTokens = candTokens + (thoughts ?? 0);
      const sumImage = (list: readonly GeminiGenerateContentModalityTokenCount[] | undefined) =>
        (list ?? []).reduce((sum, e) => sum + (e.modality?.toUpperCase() === 'IMAGE' ? readFiniteJsonNumber(e.tokenCount) ?? 0 : 0), 0);
      const inImg = Array.isArray(u.promptTokensDetails) && u.promptTokensDetails.length > 0 ? Math.min(inputTokens, sumImage(u.promptTokensDetails)) : undefined;
      const outImg = Array.isArray(u.candidatesTokensDetails) && u.candidatesTokensDetails.length > 0 ? Math.min(candTokens, sumImage(u.candidatesTokensDetails)) : undefined;
      yield {
        type: 'usage',
        usage: {
          ...(hasIn ? { inputTokens } : {}),
          ...(hasOut ? { outputTokens } : {}),
          totalTokens: total ?? (inputTokens + outputTokens),
          ...(hasIn && inImg !== undefined ? { inputTextTokens: inputTokens - inImg, inputImageTokens: inImg } : {}),
          ...(hasOut && outImg !== undefined ? { outputTextTokens: outputTokens - outImg, outputImageTokens: outImg } : {}),
        },
      };
    }
  }
};

const writeGeminiImageEvents = async function* (
  records: AsyncIterable<ImageIRRecord>,
  modelVersion: string,
): AsyncGenerator<ProtocolFrame<GeminiGenerateContentStreamEvent>> {
  const images: CanonicalGeneratedImage[] = [];
  let usage: CanonicalImageUsage | undefined;
  for await (const record of records) {
    if (record.type === 'image') images.push(record.image);
    else if (record.type === 'usage') usage = record.usage;
    else if (record.type === 'error') {
      yield eventFrame<GeminiGenerateContentStreamEvent>({ error: geminiGenerateContentErrorFromIR(record.error, record.status) });
      yield doneFrame();
      return;
    }
  }
  if (images.length === 0) {
    yield eventFrame<GeminiGenerateContentStreamEvent>({
      error: geminiGenerateContentErrorFromIR({ message: 'Image upstream response did not contain inline image data.', type: 'server_error' }, 502),
    });
    yield doneFrame();
    return;
  }
  const modDetails = (text: number | undefined, img: number | undefined): GeminiGenerateContentModalityTokenCount[] | undefined => {
    const out: GeminiGenerateContentModalityTokenCount[] = [];
    if (typeof text === 'number' && text > 0) out.push({ modality: 'TEXT', tokenCount: text });
    if (typeof img === 'number' && img > 0) out.push({ modality: 'IMAGE', tokenCount: img });
    return out.length > 0 ? out : undefined;
  };
  let usageMetadata: GeminiGenerateContentUsageMetadata | undefined;
  if (usage !== undefined) {
    const promptTokensDetails = modDetails(usage.inputTextTokens, usage.inputImageTokens);
    const candidatesTokensDetails = modDetails(usage.outputTextTokens, usage.outputImageTokens);
    const meta: GeminiGenerateContentUsageMetadata = {
      ...(typeof usage.inputTokens === 'number' ? { promptTokenCount: usage.inputTokens } : {}),
      ...(typeof usage.outputTokens === 'number' ? { candidatesTokenCount: usage.outputTokens } : {}),
      ...(typeof usage.totalTokens === 'number' ? { totalTokenCount: usage.totalTokens } : {}),
      ...(promptTokensDetails === undefined ? {} : { promptTokensDetails }),
      ...(candidatesTokensDetails === undefined ? {} : { candidatesTokensDetails }),
    };
    if (Object.keys(meta).length > 0) usageMetadata = meta;
  }
  yield eventFrame<GeminiGenerateContentStreamEvent>({
    modelVersion,
    candidates: images.map((img, index) => ({
      index,
      content: { role: 'model', parts: [{ inlineData: { mimeType: img.mimeType, data: img.b64Json } }] },
      finishReason: 'STOP',
    })),
    ...(usageMetadata === undefined ? {} : { usageMetadata }),
  });
  yield doneFrame();
};

export const openAIImagesResultToProtocolFrames = (
  result: OpenAIImagesResultEx,
  operation: ImageOperation,
): readonly ProtocolFrame<OpenAIImagesStreamEvent>[] | null => {
  const b64Images = (Array.isArray(result.data) ? result.data : [])
    .map(item => item.b64_json)
    .filter((v): v is string => typeof v === 'string' && v.length > 0);
  if (b64Images.length === 0) return null;
  const type = operation === 'edit' ? 'image_edit.completed' : 'image_generation.completed';
  return [
    ...b64Images.map((b64, index) => eventFrame<OpenAIImagesStreamEvent>({
      type,
      b64_json: b64,
      created_at: result.created,
      ...(result.background === undefined ? {} : { background: result.background }),
      ...(result.output_format === undefined ? {} : { output_format: result.output_format }),
      ...(result.size === undefined ? {} : { size: result.size }),
      ...(result.quality === undefined ? {} : { quality: result.quality }),
      ...(index === b64Images.length - 1 && result.usage !== undefined ? { usage: result.usage } : {}),
    })),
    doneFrame(),
  ];
};

const readOpenAIImageEvents = async function* (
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
          image: { mimeType: outputFormatToMime(typeof event.output_format === 'string' ? event.output_format : undefined), b64Json: event.b64_json },
        };
      }
    } else if (isOpenAIImagesCompletedEvent(event)) {
      if (typeof event.b64_json === 'string' && event.b64_json.length > 0) {
        sawImage = true;
        yield {
          type: 'image',
          image: { mimeType: outputFormatToMime(typeof event.output_format === 'string' ? event.output_format : undefined), b64Json: event.b64_json },
        };
      }
      if (isJsonObject(event.usage)) {
        const u = event.usage as OpenAIImagesUsageEx;
        const inputTokens = readFiniteJsonNumber(u.input_tokens);
        const outputTokens = readFiniteJsonNumber(u.output_tokens);
        const totalTokens = readFiniteJsonNumber(u.total_tokens);
        const inputTextTokens = readFiniteJsonNumber(u.input_tokens_details?.text_tokens);
        const inputImageTokens = readFiniteJsonNumber(u.input_tokens_details?.image_tokens);
        const outputTextTokens = readFiniteJsonNumber(u.output_tokens_details?.text_tokens);
        const outputImageTokens = readFiniteJsonNumber(u.output_tokens_details?.image_tokens);
        const parsed: CanonicalImageUsage = {
          ...(inputTokens === undefined ? {} : { inputTokens }),
          ...(outputTokens === undefined ? {} : { outputTokens }),
          ...(totalTokens === undefined ? {} : { totalTokens }),
          ...(inputTextTokens === undefined ? {} : { inputTextTokens }),
          ...(inputImageTokens === undefined ? {} : { inputImageTokens }),
          ...(outputTextTokens === undefined ? {} : { outputTextTokens }),
          ...(outputImageTokens === undefined ? {} : { outputImageTokens }),
        };
        if (Object.keys(parsed).length > 0) usage = parsed;
      }
    }
  }
  if (!sawImage) {
    yield { type: 'error', status: 502, error: { message: 'Image upstream stream ended without a completed image.', type: 'server_error', code: 'bad_gateway' } };
    return;
  }
  if (usage !== undefined) yield { type: 'usage', usage };
};

const writeOpenAIImageEvents = async function* (
  records: AsyncIterable<ImageIRRecord>,
  operation: ImageOperation,
  echo: OpenAIImagesResponseEcho = {},
  created = Math.floor(Date.now() / 1000),
): AsyncGenerator<ProtocolFrame<OpenAIImagesStreamEvent>> {
  const partialType = operation === 'edit' ? 'image_edit.partial_image' : 'image_generation.partial_image';
  const completedType = operation === 'edit' ? 'image_edit.completed' : 'image_generation.completed';
  const images: CanonicalGeneratedImage[] = [];
  let usage: CanonicalImageUsage | undefined;
  const echoFields = (mimeType: string) => {
    const outputFormat = mimeToOutputFormat(mimeType) ?? echo.outputFormat;
    return {
      created_at: created,
      ...(echo.background === undefined ? {} : { background: echo.background }),
      ...(outputFormat === undefined ? {} : { output_format: outputFormat }),
      ...(echo.size === undefined ? {} : { size: echo.size }),
      ...(echo.quality === undefined ? {} : { quality: echo.quality }),
    };
  };

  for await (const record of records) {
    if (record.type === 'partial-image') {
      yield eventFrame<OpenAIImagesStreamEvent>({
        type: partialType,
        partial_image_index: record.index,
        b64_json: record.image.b64Json,
        ...echoFields(record.image.mimeType),
      });
    } else if (record.type === 'image') images.push(record.image);
    else if (record.type === 'usage') usage = record.usage;
    else {
      yield eventFrame<OpenAIImagesStreamEvent>({ type: 'error', error: openaiChatCompletionsErrorFromIR(record.error) });
      yield doneFrame();
      return;
    }
  }

  if (images.length === 0) {
    yield eventFrame<OpenAIImagesStreamEvent>({
      type: 'error',
      error: openaiChatCompletionsErrorFromIR({ message: 'Translated image result did not contain inline image data.', type: 'server_error', code: 'bad_gateway' }),
    });
    yield doneFrame();
    return;
  }

  let wireUsage: OpenAIImagesUsageEx | undefined;
  if (usage !== undefined) {
    const u: OpenAIImagesUsageEx = {
      ...(usage.inputTokens === undefined ? {} : { input_tokens: usage.inputTokens }),
      ...(usage.outputTokens === undefined ? {} : { output_tokens: usage.outputTokens }),
      ...(usage.totalTokens === undefined ? {} : { total_tokens: usage.totalTokens }),
      ...(usage.inputTextTokens !== undefined || usage.inputImageTokens !== undefined
        ? { input_tokens_details: { text_tokens: usage.inputTextTokens ?? 0, image_tokens: usage.inputImageTokens ?? 0 } }
        : {}),
      ...(usage.outputTextTokens !== undefined || usage.outputImageTokens !== undefined
        ? { output_tokens_details: { text_tokens: usage.outputTextTokens ?? 0, image_tokens: usage.outputImageTokens ?? 0 } }
        : {}),
    };
    if (Object.keys(u).length > 0) wireUsage = u;
  }

  for (const [index, image] of images.entries()) {
    yield eventFrame<OpenAIImagesStreamEvent>({
      type: completedType,
      b64_json: image.b64Json,
      ...echoFields(image.mimeType),
      ...(index === images.length - 1 && wireUsage !== undefined ? { usage: wireUsage } : {}),
    });
  }
  yield doneFrame();
};

const geminiToOpenAIError: ApiErrorTranslator = (status, body) => {
  const ir = readGeminiGenerateContentErrorBody(body);
  return ir === undefined ? undefined : { status, body: { error: openaiChatCompletionsErrorFromIR(ir) } };
};

const openAIToGeminiError: ApiErrorTranslator = (status, body) => {
  const ir = readOpenAIChatCompletionsErrorBody(body);
  if (ir === undefined) return undefined;
  const restated = geminiGenerateContentErrorFromIR(ir, status);
  return { status: restated.code, body: { error: restated } };
};

export const parseGeminiGenerateContentImageRequest = (
  payload: GeminiGenerateContentPayload<TextValue>,
): { readonly type: 'ok'; readonly value: ParsedGeminiGenerateContentImageRequest } | TranslateInputError =>
  captureInputError(() => readGeminiImageRequest(payload));

export const parseOpenAIImagesEditsForGeminiGenerateContent = (
  request: OpenAIImagesEditsRequest,
): { readonly type: 'ok'; readonly value: ParsedOpenAIImagesRequest } | TranslateInputError =>
  captureInputError(() => {
    if (request.images.length === 0) throw new TranslateInputException('Image edits require at least one input image.', { param: 'image' });
    const parsed = readOpenAIParams('edit', request.parameters, request.mask !== undefined, true);
    assertGeminiCompatible(parsed.request);
    return parsed;
  });

export const routeOpenAIImagesGenerationsViaGeminiGenerateContent = (
  payload: OpenAIImagesGenerationsPayload,
  options?: { readonly created?: number },
): TranslateTrip<GeminiGenerateContentPayload<TextValue>, OpenAIImagesStreamEvent, GeminiGenerateContentStreamEvent> | TranslateInputError => {
  const built = captureInputError(() => {
    const parsed = readOpenAIParams('generate', payload, false, false);
    return { target: writeGeminiImagePayload(parsed.request, parsed.prompt, []), echo: parsed.echo };
  });
  if (built.type === 'input-error') return built;
  return {
    type: 'trip',
    target: built.value.target,
    error: geminiToOpenAIError,
    events: frames => writeOpenAIImageEvents(readGeminiImageEvents(frames), 'generate', built.value.echo, options?.created),
  };
};

export const routeOpenAIImagesEditsViaGeminiGenerateContent = (
  parsed: ParsedOpenAIImagesRequest,
  resolvedImages: readonly CanonicalInlineImage[],
  options?: { readonly created?: number },
): TranslateTrip<GeminiGenerateContentPayload<TextValue>, OpenAIImagesStreamEvent, GeminiGenerateContentStreamEvent> | TranslateInputError => {
  const built = captureInputError(() => writeGeminiImagePayload(parsed.request, parsed.prompt, resolvedImages));
  if (built.type === 'input-error') return built;
  return {
    type: 'trip',
    target: built.value,
    error: geminiToOpenAIError,
    events: frames => writeOpenAIImageEvents(readGeminiImageEvents(frames), 'edit', parsed.echo, options?.created),
  };
};

export const routeCanonicalImageViaOpenAIImagesGenerations = (
  request: CanonicalImageRequest,
  prompt: string,
  options: { readonly modelVersion: string },
): TranslateTrip<OpenAIImagesGenerationsPayload, GeminiGenerateContentStreamEvent, OpenAIImagesStreamEvent> => ({
  type: 'trip',
  target: writeOpenAIParams(request, prompt),
  error: openAIToGeminiError,
  events: frames => writeGeminiImageEvents(readOpenAIImageEvents(frames), options.modelVersion),
});

export const routeCanonicalImageViaOpenAIImagesEdits = (
  request: CanonicalImageRequest,
  prompt: string,
  uploadedImages: readonly UploadedFile[],
  options: { readonly modelVersion: string },
): TranslateTrip<OpenAIImagesEditsRequest, GeminiGenerateContentStreamEvent, OpenAIImagesStreamEvent> => ({
  type: 'trip',
  target: { images: uploadedImages.map(file => ({ type: 'upload' as const, file })), parameters: writeOpenAIParams(request, prompt) },
  error: openAIToGeminiError,
  events: frames => writeGeminiImageEvents(readOpenAIImageEvents(frames), options.modelVersion),
});
