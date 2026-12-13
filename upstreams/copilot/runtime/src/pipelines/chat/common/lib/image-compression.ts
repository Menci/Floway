import {
  dimensionsFromBytes,
  fitWithin,
  type ImageProcessor,
  type ImageSizeCalculator,
  type SizeCaps,
} from '@floway-dev/platform';
import {
  decodeForgivingBase64,
  encodeBase64,
  isBase64ImageDataUrl,
  isImageMediaType,
  isLazyText,
  matchInlineDataUrlPrefix,
  materializeLazyText,
  mediaTypeEssence,
  parseBase64ImageDataUrl,
  type LazyTextBlobStore,
  type TextValue,
} from '@floway-dev/protocols/common';

export const isCompressibleImageDataUrl = (imageUrl: TextValue): boolean => {
  if (typeof imageUrl === 'string') return isBase64ImageDataUrl(imageUrl);
  const matched = matchInlineDataUrlPrefix(imageUrl);
  return matched !== null && isImageMediaType(mediaTypeEssence(matched.mimeType));
};

export const materializeImageText = async (
  value: TextValue,
  label: string,
  fileStore: LazyTextBlobStore | undefined,
  blobCache: Map<string, Promise<string>>,
): Promise<string> => {
  if (!isLazyText(value)) return value;
  if (fileStore === undefined) {
    throw new Error(`Cannot compress LazyText ${label} image without a fileStore`);
  }
  return await materializeLazyText(value, fileStore, blobCache);
};

const compressBase64ImageToWebp = async (
  base64: string,
  calculator: ImageSizeCalculator,
  imageProcessor: ImageProcessor,
): Promise<string> => {
  const bytes = decodeForgivingBase64(base64);
  const source = dimensionsFromBytes(bytes);
  const target = source ? calculator(source) : null;
  return encodeBase64(await imageProcessor.compressToWebp(bytes, target));
};

// Recompresses a `data:image/*;base64,...` URL to a WebP data URL. Returns the
// original URL unchanged when it is not a base64 image data URL (e.g. a remote
// https image reference, which the egress forwards as-is).
const compressImageDataUrlToWebp = async (
  url: string,
  calculator: ImageSizeCalculator,
  imageProcessor: ImageProcessor,
): Promise<string> => {
  const parsed = parseBase64ImageDataUrl(url);
  if (parsed === null) return url;
  const webp = await compressBase64ImageToWebp(parsed.base64, calculator, imageProcessor);
  return `data:image/webp;base64,${webp}`;
};

// A single agentic request often replays the same screenshot across many turns,
// so the boundary stages run `Promise.all` over dozens of inline images
// that hash to the same cache key. Without dedup, every duplicate races a
// concurrent cache write on that one key, tripping Cloudflare KV's per-key
// 1-write/sec limit and wasting work on the Node target. The returned function
// shares one in-flight compression per input for its lifetime.
const memoize = <TInput extends string, TOutput>(
  compute: (input: TInput) => Promise<TOutput>,
): ((input: TInput) => Promise<TOutput>) => {
  const cache = new Map<TInput, Promise<TOutput>>();
  return input => {
    let pending = cache.get(input);
    if (!pending) {
      pending = compute(input);
      cache.set(input, pending);
    }
    return pending;
  };
};

export const memoizedDataUrlCompressor = (
  calculator: ImageSizeCalculator,
  imageProcessor: ImageProcessor,
): ((url: string) => Promise<string>) =>
  memoize(url => compressImageDataUrlToWebp(url, calculator, imageProcessor));

export const memoizedBase64Compressor = (
  calculator: ImageSizeCalculator,
  imageProcessor: ImageProcessor,
): ((base64: string) => Promise<string>) =>
  memoize(base64 => compressBase64ImageToWebp(base64, calculator, imageProcessor));

// Per-model image caps for the Copilot OpenAI Responses/OpenAI Chat Completions egress, measured from the
// model's server-side downscale point (the size beyond which extra pixels are
// discarded), so the calculator reproduces exactly what the upstream would do:
//
// - gpt-4o / gpt-4.1: tile encoder — samples within a 2048px box with the short
//   edge clamped to 768px.
// - gpt-5-mini: patch encoder, but likewise clamps the short edge to 768px.
// - gpt-5.4 / gpt-5.4-mini / gpt-5.5 / gpt-5.6-{sol,terra,luna} (and any
//   other model via the fallback): patch encoder capped at ~2500 32px
//   patches (~2.56 MP) within a 2048px box.
// - Gemini: no documented sampling cap; we clamp the long edge to 2048px to
//   keep tile/token cost bounded.
//
// Unknown models fall back to the gpt-5.5 budget — the most permissive cap —
// so we never over-shrink an image a model might actually use at full detail.
export const targetSizeForOpenAIResponsesChat = (upstreamModelId: string): ImageSizeCalculator => {
  let caps: SizeCaps;
  if (upstreamModelId.startsWith('gemini')) caps = { maxLongEdge: 2048 };
  else if (upstreamModelId.startsWith('gpt-4o') || /^gpt-4\.1(?!-?(?:mini|nano))/.test(upstreamModelId)) caps = { maxLongEdge: 2048, maxShortEdge: 768 };
  else if (upstreamModelId.startsWith('gpt-5-mini')) caps = { maxLongEdge: 2048, maxShortEdge: 768 };
  else caps = { maxLongEdge: 2048, maxArea: 2_560_000 };
  return source => fitWithin(source, caps);
};
