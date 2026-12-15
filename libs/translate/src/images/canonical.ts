import {
  mediaTypeEssence,
  type TextValue,
} from '@floway-dev/protocols/common';

export type ImageTranslationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly message: string };

export type ImageOperation = 'generate' | 'edit';
export type ImageBackground = 'auto' | 'transparent' | 'opaque';
export type ImageOutputFormat = 'png' | 'jpeg' | 'webp';
export type ImageResponseFormat = 'b64_json' | 'url';

export interface CanonicalInlineImage {
  readonly mimeType: string;
  readonly data: TextValue;
}

export interface CanonicalImageEchoMetadata {
  readonly background?: 'transparent' | 'opaque';
  readonly outputFormat?: ImageOutputFormat;
  readonly size?: string;
  readonly quality?: string;
}

// Protocol-agnostic representation of an image generation or edit request
// across pure image APIs and multimodal chat APIs. Keeps raw `promptSegments`
// and `inputImages` unresolved so `@floway-dev/translate` stays runtime- and
// I/O-independent while data-plane handles lazy blobs and external fetches.
export interface CanonicalImageRequest {
  readonly operation: ImageOperation;
  readonly promptSegments: readonly TextValue[];
  readonly inputImages: readonly CanonicalInlineImage[];
  readonly hasMask?: boolean;
  readonly n: number;
  // Pixel dimensions (`'<width>x<height>'`) or `'auto'` when supplied as size.
  readonly size?: string;
  // Normalized `'<width>:<height>'` ratio (e.g. `'16:9'`) when supplied as ratio.
  readonly aspectRatio?: string;
  readonly background?: ImageBackground;
  readonly outputFormat?: ImageOutputFormat;
  readonly outputCompression?: number;
  readonly responseFormat?: ImageResponseFormat;
  readonly quality?: string;
  readonly stream: boolean;
  readonly echoMetadata: CanonicalImageEchoMetadata;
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

export interface CanonicalImageResponse {
  readonly created: number;
  readonly images: readonly CanonicalGeneratedImage[];
  readonly usage?: CanonicalImageUsage;
  readonly background?: 'transparent' | 'opaque';
  readonly outputFormat?: ImageOutputFormat;
  readonly size?: string;
  readonly quality?: string;
}

export interface AspectRatioOption {
  readonly label: string;
  readonly ratio: number;
}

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
): { readonly width: number; readonly height: number } | null => {
  const match = /^(\d+)x(\d+)$/i.exec(size.trim());
  if (match === null) return null;
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  return { width, height };
};

export const parseAspectRatio = (
  ratio: string,
): { readonly width: number; readonly height: number } | null => {
  const match = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(ratio.trim());
  if (match === null) return null;
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  return { width, height };
};

export const closestAspectRatioForDimensions = (
  width: number,
  height: number,
  supported: readonly AspectRatioOption[],
): string => {
  const targetRatio = width / height;
  let best = supported[0]!;
  let bestDistance = Math.abs(Math.log(targetRatio / best.ratio));
  for (let i = 1; i < supported.length; i++) {
    const candidate = supported[i]!;
    const distance = Math.abs(Math.log(targetRatio / candidate.ratio));
    if (distance < bestDistance) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return best.label;
};

export const aspectRatioToStandardSize = (
  aspectRatio: string,
): ImageTranslationResult<'1024x1024' | '1536x1024' | '1024x1536'> => {
  const parsed = parseAspectRatio(aspectRatio);
  if (parsed === null) {
    return { ok: false, message: `Invalid aspectRatio '${aspectRatio}'.` };
  }
  if (parsed.width === parsed.height) return { ok: true, value: '1024x1024' };
  return { ok: true, value: parsed.width > parsed.height ? '1536x1024' : '1024x1536' };
};
