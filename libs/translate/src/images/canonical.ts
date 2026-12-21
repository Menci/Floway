import type { IRErrorPayload } from '../ir/output/error.ts';
import { TranslateInputException } from '../shared/input-error.ts';
import type { ApiErrorTranslator, TranslateInputError } from '../types.ts';
import type { TextValue } from '@floway-dev/json-shared';
import { mediaTypeEssence } from '@floway-dev/protocols/common';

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

// Protocol-agnostic image generation/edit options shared across pure image APIs
// and multimodal chat APIs. Source-specific content carriers (such as Gemini
// LazyText prompt segments or OpenAI response-echo fields) stay on each
// protocol's parsed request wrapper.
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

export interface CanonicalImageUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly totalTokens?: number;
  readonly inputTextTokens?: number;
  readonly inputImageTokens?: number;
  readonly outputTextTokens?: number;
  readonly outputImageTokens?: number;
}

export interface CanonicalGeneratedImage {
  readonly mimeType: string;
  readonly b64Json: string;
}

// Streaming IR records carried between image target readers and source writers.
// Unifies partial previews, final generated images, usage accounting, policy
// refusals, empty-response contract errors, and in-band protocol error frames.
export type ImageIRRecord =
  | { readonly type: 'partial-image'; readonly index: number; readonly image: CanonicalGeneratedImage }
  | { readonly type: 'image'; readonly image: CanonicalGeneratedImage }
  | { readonly type: 'usage'; readonly usage: CanonicalImageUsage }
  | { readonly type: 'error'; readonly error: IRErrorPayload; readonly status?: number };

export const captureImageInputError = <T>(
  fn: () => T,
): { readonly type: 'ok'; readonly value: T } | TranslateInputError => {
  try {
    return { type: 'ok', value: fn() };
  } catch (error) {
    if (error instanceof TranslateInputException) return error.failure;
    throw error;
  }
};

export const composeImageErrorTranslator = (
  readError: (body: unknown) => IRErrorPayload | undefined,
  writeError: (error: IRErrorPayload, status: number) => { readonly status: number; readonly body: unknown },
): ApiErrorTranslator => (status, body) => {
  const ir = readError(body);
  return ir === undefined ? undefined : writeError(ir, status);
};

export const outputFormatToMime = (format: string | undefined): string => {
  switch (format?.toLowerCase()) {
  case 'jpeg':
  case 'jpg':
    return 'image/jpeg';
  case 'webp':
    return 'image/webp';
  default:
    return 'image/png';
  }
};

export const mimeToOutputFormat = (mimeType: string | undefined): ImageOutputFormat | undefined => {
  if (mimeType === undefined) return undefined;
  const essence = mediaTypeEssence(mimeType);
  switch (essence) {
  case 'image/png':
  case 'image/x-png':
    return 'png';
  case 'image/jpeg':
  case 'image/jpg':
  case 'image/pjpeg':
    return 'jpeg';
  case 'image/webp':
    return 'webp';
  default:
    return undefined;
  }
};

export const parsePixelDimensions = (
  size: string,
): CanonicalImageDimensions | null => {
  const match = /^(\d+)x(\d+)$/i.exec(size.trim());
  if (match === null) return null;
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  return { width, height };
};

export const parseAspectRatio = (
  ratio: string,
): CanonicalImageDimensions | null => {
  const match = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(ratio.trim());
  if (match === null) return null;
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  return { width, height };
};
