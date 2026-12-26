import type { IRErrorPayload } from '../../ir/output/error.ts';
import { geminiGenerateContentErrorFromIR } from '../../protocols/gemini-generate-content/as-source/error.ts';
import {
  geminiGenerateContentErrorFromEvent,
  readGeminiGenerateContentErrorBody,
} from '../../protocols/gemini-generate-content/as-target/error.ts';
import { TranslateInputException } from '../../shared/input-error.ts';
import {
  mimeToOutputFormat,
  outputFormatToMime,
  parseAspectRatio,
  parsePixelDimensions,
  type CanonicalGeneratedImage,
  type CanonicalImageAspectRatio,
  type CanonicalImageRequest,
  type CanonicalImageSize,
  type CanonicalImageUsage,
  type CanonicalInlineImage,
  type ImageBackground,
  type ImageIRRecord,
  type ImageOutputFormat,
} from '../canonical.ts';
import { readFiniteJsonNumber, readSafeJsonInteger, type TextValue } from '@floway-dev/json-shared';
import {
  doneFrame,
  eventFrame,
  googleRpcHttpStatusCode,
  isImageMediaType,
  mediaTypeEssence,
  type GoogleRpcErrorResponse,
  type ProtocolFrame,
} from '@floway-dev/protocols/common';
import {
  createGeminiGenerateContentEventAccumulator,
  geminiGenerateContentPartKind,
  isGeminiGenerateContentErrorEvent,
  type GeminiGenerateContentCandidate,
  type GeminiGenerateContentImageConfig,
  type GeminiGenerateContentImageOutputOptions,
  type GeminiGenerateContentModalityTokenCount,
  type GeminiGenerateContentPart,
  type GeminiGenerateContentPayload,
  type GeminiGenerateContentStreamEvent,
  type GeminiGenerateContentUsageMetadata,
} from '@floway-dev/protocols/gemini-generate-content';

interface AspectRatioOption {
  readonly label: string;
  readonly ratio: number;
}

// Standard aspect ratios supported across Gemini image generation models.
// https://github.com/googleapis/js-genai/blob/6637766b46492c185db94cbf760124cd921a780c/src/types.ts#L3208-L3212
const GEMINI_IMAGE_ASPECT_RATIOS: readonly [AspectRatioOption, ...AspectRatioOption[]] = [
  { label: '1:1', ratio: 1 },
  { label: '3:2', ratio: 3 / 2 },
  { label: '2:3', ratio: 2 / 3 },
  { label: '4:3', ratio: 4 / 3 },
  { label: '3:4', ratio: 3 / 4 },
  { label: '5:4', ratio: 5 / 4 },
  { label: '4:5', ratio: 4 / 5 },
  { label: '16:9', ratio: 16 / 9 },
  { label: '9:16', ratio: 9 / 16 },
  { label: '21:9', ratio: 21 / 9 },
];

const closestGeminiAspectRatioForDimensions = (width: number, height: number): string => {
  const targetRatio = width / height;
  const [first, ...rest] = GEMINI_IMAGE_ASPECT_RATIOS;
  let best = first;
  let bestDistance = Math.abs(Math.log(targetRatio / best.ratio));
  for (const candidate of rest) {
    const distance = Math.abs(Math.log(targetRatio / candidate.ratio));
    if (distance < bestDistance) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return best.label;
};

// Symbolic sizes defined by Gemini `ImageConfig.imageSize` / `ImageSize` enum.
// https://github.com/googleapis/js-genai/blob/6637766b46492c185db94cbf760124cd921a780c/src/types.ts#L3213-L3218
const GEMINI_SYMBOLIC_IMAGE_SIZES = new Set([
  'IMAGE_SIZE_UNSPECIFIED',
  'IMAGE_SIZE_FIVE_TWELVE',
  'IMAGE_SIZE_ONE_K',
  'IMAGE_SIZE_TWO_K',
  'IMAGE_SIZE_FOUR_K',
  '512',
  '512PX',
  '0.5K',
  '1K',
  '2K',
  '4K',
  '8K',
]);

// Named aspect ratios defined by `ImageResponseFormat.aspectRatio` (`AspectRatio` enum).
// https://github.com/googleapis/js-genai/blob/6637766b46492c185db94cbf760124cd921a780c/src/types.ts#L3208-L3212
const GEMINI_NAMED_ASPECT_RATIOS: Readonly<Record<string, string>> = {
  ASPECT_RATIO_ONE_BY_ONE: '1:1',
  ASPECT_RATIO_TWO_BY_THREE: '2:3',
  ASPECT_RATIO_THREE_BY_TWO: '3:2',
  ASPECT_RATIO_THREE_BY_FOUR: '3:4',
  ASPECT_RATIO_FOUR_BY_THREE: '4:3',
  ASPECT_RATIO_FOUR_BY_FIVE: '4:5',
  ASPECT_RATIO_FIVE_BY_FOUR: '5:4',
  ASPECT_RATIO_NINE_BY_SIXTEEN: '9:16',
  ASPECT_RATIO_SIXTEEN_BY_NINE: '16:9',
  ASPECT_RATIO_TWENTY_ONE_BY_NINE: '21:9',
  ASPECT_RATIO_ONE_BY_EIGHT: '1:8',
  ASPECT_RATIO_EIGHT_BY_ONE: '8:1',
  ASPECT_RATIO_ONE_BY_FOUR: '1:4',
  ASPECT_RATIO_FOUR_BY_ONE: '4:1',
};

// Finish reasons that indicate Gemini refused generation due to content policy
// rather than an upstream outage or malformed response.
// https://ai.google.dev/api/generate-content#FinishReason
const GEMINI_POLICY_REFUSAL_FINISH_REASONS = new Set([
  'SAFETY',
  'RECITATION',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
  'IMAGE_SAFETY',
  'IMAGE_PROHIBITED_CONTENT',
  'IMAGE_RECITATION',
]);

const normalizeGeminiAspectRatio = (aspectRatio: string): CanonicalImageAspectRatio | undefined => {
  const trimmed = aspectRatio.trim();
  const upper = trimmed.toUpperCase();
  if (upper === 'ASPECT_RATIO_UNSPECIFIED') return undefined;
  const label = GEMINI_NAMED_ASPECT_RATIOS[upper] ?? trimmed.replace(/^ASPECT_RATIO_/i, '').replace('_', ':');
  const dims = parseAspectRatio(label);
  if (dims === null) {
    throw new TranslateInputException(
      `Unsupported generationConfig.imageConfig.aspectRatio '${aspectRatio}'.`,
      { param: 'generationConfig.imageConfig.aspectRatio' },
    );
  }
  return { label, ...dims };
};

const parseGeminiImageSizing = (
  payload: GeminiGenerateContentPayload<TextValue>,
): {
  readonly size?: CanonicalImageSize;
  readonly aspectRatio?: CanonicalImageAspectRatio;
} => {
  const imageConfig = payload.generationConfig?.imageConfig;
  const responseFormatImage = payload.generationConfig?.responseFormat?.image;
  let size: CanonicalImageSize | undefined;
  const imageSize = imageConfig?.imageSize ?? responseFormatImage?.imageSize;
  if (imageSize !== undefined && imageSize.trim() !== '') {
    const trimmed = imageSize.trim();
    if (trimmed.toLowerCase() === 'auto') {
      size = 'auto';
    } else {
      const dims = parsePixelDimensions(trimmed);
      if (dims !== null) {
        size = { raw: trimmed, ...dims };
      } else if (!GEMINI_SYMBOLIC_IMAGE_SIZES.has(trimmed.toUpperCase())) {
        throw new TranslateInputException(
          `Unsupported generationConfig.imageConfig.imageSize '${imageSize}'.`,
          { param: 'generationConfig.imageConfig.imageSize' },
        );
      }
    }
  }

  let aspectRatio: CanonicalImageAspectRatio | undefined;
  const rawRatio = imageConfig?.aspectRatio ?? responseFormatImage?.aspectRatio;
  if (rawRatio !== undefined && rawRatio.trim() !== '') {
    aspectRatio = normalizeGeminiAspectRatio(rawRatio);
  }

  return {
    ...(size !== undefined ? { size } : {}),
    ...(aspectRatio !== undefined ? { aspectRatio } : {}),
  };
};

// Maps Gemini `ImageConfig.background` enum values to canonical background values.
// https://github.com/googleapis/js-genai/blob/6637766b46492c185db94cbf760124cd921a780c/src/types.ts#L1464-L1481
const parseGeminiBackground = (raw: string | undefined): ImageBackground | undefined => {
  if (raw === undefined) return undefined;
  switch (raw.toUpperCase()) {
  case 'BACKGROUND_UNSPECIFIED':
  case 'AUTO':
    return 'auto';
  case 'TRANSPARENT':
    return 'transparent';
  case 'OPAQUE':
    return 'opaque';
  default:
    throw new TranslateInputException(
      `Unsupported generationConfig.imageConfig.background '${raw}'.`,
      { param: 'generationConfig.imageConfig.background' },
    );
  }
};

const toGeminiBackground = (background: ImageBackground): 'AUTO' | 'TRANSPARENT' | 'OPAQUE' => {
  switch (background) {
  case 'auto': return 'AUTO';
  case 'transparent': return 'TRANSPARENT';
  case 'opaque': return 'OPAQUE';
  }
};

const parseGeminiOutputFormat = (
  payload: GeminiGenerateContentPayload<TextValue>,
): {
  readonly outputFormat?: ImageOutputFormat;
  readonly outputCompression?: number;
} => {
  const imageOutputOptions = payload.generationConfig?.imageConfig?.imageOutputOptions;
  const raw = imageOutputOptions?.mimeType ?? payload.generationConfig?.responseFormat?.image?.mimeType;
  let outputFormat: ImageOutputFormat | undefined;
  if (raw !== undefined) {
    outputFormat = mimeToOutputFormat(raw);
    if (outputFormat === undefined) {
      switch (raw.trim().toLowerCase()) {
      case 'image_png':
        outputFormat = 'png';
        break;
      case 'image_jpeg':
        outputFormat = 'jpeg';
        break;
      case 'image_webp':
        outputFormat = 'webp';
        break;
      default:
        throw new TranslateInputException(
          `Unsupported Gemini image output mimeType '${raw}'.`,
          { param: 'generationConfig.imageConfig.imageOutputOptions.mimeType' },
        );
      }
    }
  }

  const compression = imageOutputOptions?.compressionQuality;
  let outputCompression: number | undefined;
  if (compression !== undefined) {
    const parsedCompression = readSafeJsonInteger(compression);
    if (parsedCompression === undefined || parsedCompression < 0 || parsedCompression > 100) {
      throw new TranslateInputException(
        'generationConfig.imageConfig.imageOutputOptions.compressionQuality must be an integer between 0 and 100.',
        { param: 'generationConfig.imageConfig.imageOutputOptions.compressionQuality' },
      );
    }
    outputCompression = parsedCompression;
  }

  return {
    ...(outputFormat !== undefined ? { outputFormat } : {}),
    ...(outputCompression !== undefined ? { outputCompression } : {}),
  };
};

const readPartKindOrThrow = (
  part: GeminiGenerateContentPart<TextValue>,
  param: string,
): ReturnType<typeof geminiGenerateContentPartKind> => {
  try {
    return geminiGenerateContentPartKind(part);
  } catch (error) {
    throw new TranslateInputException(
      error instanceof Error ? error.message : String(error),
      { param },
    );
  }
};

export interface ParsedGeminiGenerateContentImageRequest {
  readonly request: CanonicalImageRequest;
  readonly promptSegments: readonly TextValue[];
  readonly inputImages: readonly CanonicalInlineImage[];
}

export const readGeminiGenerateContentImageRequest = (
  payload: GeminiGenerateContentPayload<TextValue>,
): ParsedGeminiGenerateContentImageRequest => {
  if ((payload.tools?.length ?? 0) > 0) {
    throw new TranslateInputException(
      'Image generation targets do not support Gemini tools.',
      { param: 'tools' },
    );
  }

  const sizing = parseGeminiImageSizing(payload);
  const background = parseGeminiBackground(payload.generationConfig?.imageConfig?.background);
  const format = parseGeminiOutputFormat(payload);

  const rawCandidateCount = payload.generationConfig?.candidateCount;
  const candidateCount = rawCandidateCount === undefined ? undefined : readSafeJsonInteger(rawCandidateCount);
  if (rawCandidateCount !== undefined && (candidateCount === undefined || candidateCount < 1)) {
    throw new TranslateInputException(
      'generationConfig.candidateCount must be a positive integer.',
      { param: 'generationConfig.candidateCount' },
    );
  }

  const promptSegments: TextValue[] = [];
  const inputImages: CanonicalInlineImage[] = [];

  for (const part of payload.systemInstruction?.parts ?? []) {
    const kind = readPartKindOrThrow(part, 'systemInstruction');
    if (kind === null || part.thought === true) continue;
    if (kind === 'text') {
      promptSegments.push(part.text!);
      continue;
    }
    throw new TranslateInputException(
      `Image generation targets do not support '${kind}' parts in systemInstruction.`,
      { param: 'systemInstruction' },
    );
  }

  // Multi-turn conversations targeting stateless image APIs keep `user` text
  // for the prompt while excluding prior `model` prose, and retain non-thought
  // images across all roles so follow-up turns can edit previously generated
  // images.
  for (const content of payload.contents ?? []) {
    const isModelTurn = content.role === 'model';
    for (const part of content.parts ?? []) {
      const kind = readPartKindOrThrow(part, 'contents');
      if (kind === null || part.thought === true) continue;
      if (kind === 'text') {
        if (!isModelTurn) promptSegments.push(part.text!);
        continue;
      }
      if (kind === 'inline_data') {
        const inlineData = part.inlineData!;
        const essence = mediaTypeEssence(inlineData.mimeType);
        if (essence === null || !isImageMediaType(essence)) {
          throw new TranslateInputException(
            `Unsupported non-image inlineData MIME type '${inlineData.mimeType}' for image generation.`,
            { param: 'contents' },
          );
        }
        inputImages.push({ mimeType: essence, data: inlineData.data });
        continue;
      }
      throw new TranslateInputException(
        `Image generation targets do not support '${kind}' parts.`,
        { param: 'contents' },
      );
    }
  }

  return {
    request: {
      operation: inputImages.length > 0 ? 'edit' : 'generate',
      n: candidateCount ?? 1,
      ...(sizing.size !== undefined ? { size: sizing.size } : {}),
      ...(sizing.aspectRatio !== undefined ? { aspectRatio: sizing.aspectRatio } : {}),
      ...(background !== undefined ? { background } : {}),
      ...(format.outputFormat !== undefined ? { outputFormat: format.outputFormat } : {}),
      ...(format.outputCompression !== undefined ? { outputCompression: format.outputCompression } : {}),
    },
    promptSegments,
    inputImages,
  };
};

// Target-side static constraints independent of resolved reference images, so
// callers can reject incompatible edit requests before performing image I/O.
export const assertGeminiGenerateContentImageRequestCompatible = (
  request: CanonicalImageRequest,
): void => {
  if (request.hasMask === true) {
    throw new TranslateInputException(
      'Gemini image targets do not support image edit masks.',
      { param: 'mask' },
    );
  }
  // Gemini image models reject `candidateCount > 1` at the API boundary.
  if (request.n > 1) {
    throw new TranslateInputException(
      `Gemini image targets support n = 1 only; received n = ${request.n}.`,
      { param: 'n' },
    );
  }
  if (request.responseFormat === 'url') {
    throw new TranslateInputException(
      "Gemini image targets do not support response_format 'url'; use 'b64_json'.",
      { param: 'response_format' },
    );
  }
};

export const writeGeminiGenerateContentImagePayload = (
  request: CanonicalImageRequest,
  prompt: string,
  resolvedImages: readonly CanonicalInlineImage[],
): GeminiGenerateContentPayload<TextValue> => {
  assertGeminiGenerateContentImageRequestCompatible(request);
  const trimmedPrompt = prompt.trim();
  if (trimmedPrompt.length === 0) {
    throw new TranslateInputException('prompt must be a non-empty string.', { param: 'prompt' });
  }
  if (request.operation === 'edit' && resolvedImages.length === 0) {
    throw new TranslateInputException('Image edits require at least one input image.', { param: 'image' });
  }

  const aspectRatio = request.aspectRatio?.label
    ?? (request.size !== undefined && request.size !== 'auto'
      ? closestGeminiAspectRatioForDimensions(request.size.width, request.size.height)
      : undefined);

  const imageOutputOptions: GeminiGenerateContentImageOutputOptions = {
    ...(request.outputFormat !== undefined ? { mimeType: outputFormatToMime(request.outputFormat) } : {}),
    ...(request.outputCompression !== undefined ? { compressionQuality: request.outputCompression } : {}),
  };

  // Omit `imageSize` so models that only accept `aspectRatio` in `ImageConfig`
  // (such as `gemini-2.5-flash-image`) work alongside newer models.
  const imageConfig: GeminiGenerateContentImageConfig = {
    ...(aspectRatio !== undefined ? { aspectRatio } : {}),
    ...(request.background !== undefined ? { background: toGeminiBackground(request.background) } : {}),
    ...(Object.keys(imageOutputOptions).length > 0 ? { imageOutputOptions } : {}),
  };

  const parts: GeminiGenerateContentPart<TextValue>[] = [
    ...resolvedImages.map(image => ({
      inlineData: { mimeType: image.mimeType, data: image.data },
    })),
    { text: trimmedPrompt },
  ];

  return {
    contents: [{ role: 'user', parts }],
    generationConfig: {
      responseModalities: ['IMAGE'],
      ...(Object.keys(imageConfig).length > 0 ? { imageConfig } : {}),
    },
  };
};

const sumModalityTokens = (
  details: readonly GeminiGenerateContentModalityTokenCount[] | undefined,
  modality: string,
): number => {
  if (details === undefined) return 0;
  let total = 0;
  for (const entry of details) {
    const count = readFiniteJsonNumber(entry.tokenCount);
    if (entry.modality?.toUpperCase() === modality && count !== undefined) {
      total += count;
    }
  }
  return total;
};

const canonicalUsageFromGemini = (
  usage: GeminiGenerateContentUsageMetadata | undefined,
): CanonicalImageUsage | undefined => {
  if (usage === undefined) return undefined;
  const promptTokenCount = readFiniteJsonNumber(usage.promptTokenCount);
  const toolUsePromptTokenCount = readFiniteJsonNumber(usage.toolUsePromptTokenCount);
  const candidatesTokenCount = readFiniteJsonNumber(usage.candidatesTokenCount);
  const thoughtsTokenCount = readFiniteJsonNumber(usage.thoughtsTokenCount);
  const totalTokenCount = readFiniteJsonNumber(usage.totalTokenCount);
  const hasInput = promptTokenCount !== undefined || toolUsePromptTokenCount !== undefined;
  const hasOutput = candidatesTokenCount !== undefined || thoughtsTokenCount !== undefined;
  if (!hasInput && !hasOutput && totalTokenCount === undefined) return undefined;

  const inputTokens = (promptTokenCount ?? 0) + (toolUsePromptTokenCount ?? 0);
  const candidatesTokens = candidatesTokenCount ?? 0;
  const outputTokens = candidatesTokens + (thoughtsTokenCount ?? 0);
  const totalTokens = totalTokenCount ?? (inputTokens + outputTokens);

  const hasPromptDetails = Array.isArray(usage.promptTokensDetails) && usage.promptTokensDetails.length > 0;
  const hasCandidatesDetails = Array.isArray(usage.candidatesTokensDetails) && usage.candidatesTokensDetails.length > 0;

  const inputImageTokens = hasPromptDetails ? Math.min(inputTokens, sumModalityTokens(usage.promptTokensDetails, 'IMAGE')) : undefined;
  const inputTextTokens = inputImageTokens !== undefined ? inputTokens - inputImageTokens : undefined;
  const outputImageTokens = hasCandidatesDetails ? Math.min(candidatesTokens, sumModalityTokens(usage.candidatesTokensDetails, 'IMAGE')) : undefined;
  const outputTextTokens = outputImageTokens !== undefined ? outputTokens - outputImageTokens : undefined;

  return {
    ...(hasInput ? { inputTokens } : {}),
    ...(hasOutput ? { outputTokens } : {}),
    totalTokens,
    ...(hasInput && inputTextTokens !== undefined ? { inputTextTokens } : {}),
    ...(hasInput && inputImageTokens !== undefined ? { inputImageTokens } : {}),
    ...(hasOutput && outputTextTokens !== undefined ? { outputTextTokens } : {}),
    ...(hasOutput && outputImageTokens !== undefined ? { outputImageTokens } : {}),
  };
};

export const readGeminiGenerateContentImageEvents = async function* (
  frames: AsyncIterable<ProtocolFrame<GeminiGenerateContentStreamEvent>>,
): AsyncGenerator<ImageIRRecord> {
  const accumulator = createGeminiGenerateContentEventAccumulator();
  for await (const frame of frames) {
    if (frame.type === 'done') break;
    if (isGeminiGenerateContentErrorEvent(frame.event)) {
      yield {
        type: 'error',
        error: geminiGenerateContentErrorFromEvent(frame.event),
        status: googleRpcHttpStatusCode(frame.event.error.code),
      };
      return;
    }
    accumulator.accept(frame.event);
  }

  const response = accumulator.result();
  const images: CanonicalGeneratedImage[] = [];
  const textParts: string[] = [];
  const finishReasons: string[] = [];

  for (const candidate of response.candidates ?? []) {
    if (typeof candidate.finishReason === 'string' && candidate.finishReason.length > 0) {
      finishReasons.push(candidate.finishReason);
    }
    for (const part of candidate.content?.parts ?? []) {
      if (part.thought === true) continue;
      if (part.inlineData !== undefined) {
        const essence = mediaTypeEssence(part.inlineData.mimeType);
        if (
          essence !== null
          && isImageMediaType(essence)
          && typeof part.inlineData.data === 'string'
          && part.inlineData.data.length > 0
        ) {
          images.push({ mimeType: essence, b64Json: part.inlineData.data });
        }
        continue;
      }
      if (typeof part.text === 'string' && part.text.trim().length > 0) {
        textParts.push(part.text.trim());
      }
    }
  }

  if (images.length === 0) {
    const blockReason = typeof response.promptFeedback?.blockReason === 'string' && response.promptFeedback.blockReason.length > 0
      ? response.promptFeedback.blockReason
      : undefined;
    const details: string[] = [];
    if (blockReason !== undefined) details.push(`blockReason=${blockReason}`);
    if (finishReasons.length > 0) details.push(`finishReason=${finishReasons.join(',')}`);
    if (textParts.length > 0) details.push(`text=${JSON.stringify(textParts.join(' ').slice(0, 200))}`);
    const suffix = details.length > 0 ? ` (${details.join('; ')})` : '';
    const isPolicyRefusal = blockReason !== undefined
      || finishReasons.some(reason => GEMINI_POLICY_REFUSAL_FINISH_REASONS.has(reason));
    yield {
      type: 'error',
      status: isPolicyRefusal ? 400 : 502,
      error: isPolicyRefusal
        ? {
            message: `Gemini upstream refused image generation due to content policy${suffix}.`,
            type: 'invalid_request_error',
            code: 'content_policy_violation',
          }
        : {
            message: `Gemini upstream did not return an image${suffix}.`,
            type: 'server_error',
            code: 'bad_gateway',
          },
    };
    return;
  }

  for (const image of images) {
    yield { type: 'image', image };
  }
  const usage = canonicalUsageFromGemini(response.usageMetadata);
  if (usage !== undefined) {
    yield { type: 'usage', usage };
  }
};

const modalityDetailsFromCanonical = (
  textTokens: number | undefined,
  imageTokens: number | undefined,
): GeminiGenerateContentModalityTokenCount[] | undefined => {
  const out: GeminiGenerateContentModalityTokenCount[] = [];
  if (typeof textTokens === 'number' && textTokens > 0) {
    out.push({ modality: 'TEXT', tokenCount: textTokens });
  }
  if (typeof imageTokens === 'number' && imageTokens > 0) {
    out.push({ modality: 'IMAGE', tokenCount: imageTokens });
  }
  return out.length > 0 ? out : undefined;
};

const geminiUsageFromCanonical = (
  usage: CanonicalImageUsage | undefined,
): GeminiGenerateContentUsageMetadata | undefined => {
  if (usage === undefined) return undefined;
  const promptTokensDetails = modalityDetailsFromCanonical(usage.inputTextTokens, usage.inputImageTokens);
  const candidatesTokensDetails = modalityDetailsFromCanonical(usage.outputTextTokens, usage.outputImageTokens);
  const out: GeminiGenerateContentUsageMetadata = {
    ...(typeof usage.inputTokens === 'number' ? { promptTokenCount: usage.inputTokens } : {}),
    ...(typeof usage.outputTokens === 'number' ? { candidatesTokenCount: usage.outputTokens } : {}),
    ...(typeof usage.totalTokens === 'number' ? { totalTokenCount: usage.totalTokens } : {}),
    ...(promptTokensDetails !== undefined ? { promptTokensDetails } : {}),
    ...(candidatesTokensDetails !== undefined ? { candidatesTokensDetails } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
};

export const writeGeminiGenerateContentImageEvents = async function* (
  records: AsyncIterable<ImageIRRecord>,
  options: { readonly modelVersion: string },
): AsyncGenerator<ProtocolFrame<GeminiGenerateContentStreamEvent>> {
  const images: CanonicalGeneratedImage[] = [];
  let usage: CanonicalImageUsage | undefined;

  for await (const record of records) {
    switch (record.type) {
    case 'partial-image':
      break;
    case 'image':
      images.push(record.image);
      break;
    case 'usage':
      usage = record.usage;
      break;
    case 'error':
      yield eventFrame<GeminiGenerateContentStreamEvent>({
        error: geminiGenerateContentErrorFromIR(record.error, record.status),
      });
      yield doneFrame();
      return;
    }
  }

  if (images.length === 0) {
    yield eventFrame<GeminiGenerateContentStreamEvent>({
      error: geminiGenerateContentErrorFromIR(
        { message: 'Image upstream response did not contain inline image data.', type: 'server_error' },
        502,
      ),
    });
    yield doneFrame();
    return;
  }

  const candidates: GeminiGenerateContentCandidate[] = images.map((image, index) => ({
    index,
    content: {
      role: 'model',
      parts: [{ inlineData: { mimeType: image.mimeType, data: image.b64Json } }],
    },
    finishReason: 'STOP',
  }));
  const usageMetadata = geminiUsageFromCanonical(usage);
  yield eventFrame<GeminiGenerateContentStreamEvent>({
    modelVersion: options.modelVersion,
    candidates,
    ...(usageMetadata !== undefined ? { usageMetadata } : {}),
  });
  yield doneFrame();
};

export const readGeminiGenerateContentImageError = (body: unknown): IRErrorPayload | undefined =>
  readGeminiGenerateContentErrorBody(body);

export const writeGeminiGenerateContentImageError = (
  error: IRErrorPayload,
  status: number,
): { readonly status: number; readonly body: GoogleRpcErrorResponse } => {
  const restated = geminiGenerateContentErrorFromIR(error, status);
  return { status: restated.code, body: { error: restated } };
};
