import {
  compressBytesToWebp,
  fitWithin,
  type ImageProcessor,
  type ImageSizeCalculator,
  type SizeCaps,
} from '@floway-dev/platform';
import { encodeHex } from '@floway-dev/protocols/common';
import { base64ToBytes, bytesToBase64, parseBase64ImageDataUrl } from '@floway-dev/upstream';

const MAX_PRODUCED_DIGESTS_PER_PROCESSOR = 512;
const textEncoder = new TextEncoder();

// Tracks content digests of WebP payloads already produced for a given
// ImageProcessor and size-cap pair. Keyed by processor + cap + content digest
// (never by input object identity) so failover retries, cloned payloads, and
// subsequent ReAct rounds avoid lossy re-encoding while still compressing
// client-supplied WebPs and images targeted at a stricter cap.
const producedDigestsByProcessor = new WeakMap<ImageProcessor, Set<string>>();

const capsKey = (caps: SizeCaps): string =>
  `${caps.maxLongEdge ?? ''}x${caps.maxShortEdge ?? ''}x${caps.maxArea ?? ''}`;

const sha256Hex = async (text: string): Promise<string> =>
  encodeHex(new Uint8Array(await crypto.subtle.digest('SHA-256', textEncoder.encode(text))));

const hasProducedDigest = (processor: ImageProcessor, key: string): boolean =>
  producedDigestsByProcessor.get(processor)?.has(key) === true;

const recordProducedDigest = (processor: ImageProcessor, key: string): void => {
  let digests = producedDigestsByProcessor.get(processor);
  if (digests === undefined) {
    digests = new Set<string>();
    producedDigestsByProcessor.set(processor, digests);
  }
  if (digests.has(key)) return;
  if (digests.size >= MAX_PRODUCED_DIGESTS_PER_PROCESSOR) {
    const oldest = digests.values().next().value;
    if (oldest !== undefined) digests.delete(oldest);
  }
  digests.add(key);
};

const compressBase64ImageToWebp = async (
  base64: string,
  mediaType: string | null,
  caps: SizeCaps,
  processor: ImageProcessor,
): Promise<string> => {
  const capPrefix = capsKey(caps);
  if (mediaType === 'image/webp') {
    const inputDigest = `${capPrefix}:${await sha256Hex(base64)}`;
    if (hasProducedDigest(processor, inputDigest)) return base64;
  }

  const calculator: ImageSizeCalculator = source => fitWithin(source, caps);
  const webp = await compressBytesToWebp(base64ToBytes(base64), calculator, processor);
  const encoded = bytesToBase64(webp);
  recordProducedDigest(processor, `${capPrefix}:${await sha256Hex(encoded)}`);
  return encoded;
};

// Recompresses a `data:image/*;base64,...` URL to a WebP data URL. Returns the
// original URL unchanged when it is not a base64 image data URL (e.g. a remote
// https image reference, which the egress forwards as-is).
const compressImageDataUrlToWebp = async (
  url: string,
  caps: SizeCaps,
  processor: ImageProcessor,
): Promise<string> => {
  const parsed = parseBase64ImageDataUrl(url);
  if (parsed === null) return url;
  const webp = await compressBase64ImageToWebp(parsed.base64, parsed.mimeType, caps, processor);
  return `data:image/webp;base64,${webp}`;
};

// A single agentic request often replays the same screenshot across many turns,
// so the compression stage runs `Promise.all` over dozens of inline images
// that hash to the same cache key. Sharing one in-flight compression per input
// avoids concurrent duplicate work and Cloudflare KV's 1-write/sec per-key limit.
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
  caps: SizeCaps,
  processor: ImageProcessor,
): ((url: string) => Promise<string>) =>
  memoize(url => compressImageDataUrlToWebp(url, caps, processor));

export const memoizedBase64Compressor = (
  caps: SizeCaps,
  processor: ImageProcessor,
): ((mediaType: string, base64: string) => Promise<string>) => {
  const cache = new Map<string, Promise<string>>();
  return (mediaType, base64) => {
    const key = `${mediaType}:${base64}`;
    let pending = cache.get(key);
    if (!pending) {
      pending = compressBase64ImageToWebp(base64, mediaType, caps, processor);
      cache.set(key, pending);
    }
    return pending;
  };
};
