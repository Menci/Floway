import { describe, expect, it } from 'vitest';

import {
  aspectRatioToStandardSize,
  closestAspectRatioForDimensions,
  GEMINI_IMAGE_ASPECT_RATIOS,
  mimeToOutputFormat,
  outputFormatToMime,
  parseAspectRatio,
  parsePixelDimensions,
} from '../../src/images/index.ts';

describe('translate/images canonical helpers', () => {
  it('maps between output formats and MIME types cleanly', () => {
    expect(outputFormatToMime('png')).toBe('image/png');
    expect(outputFormatToMime('jpeg')).toBe('image/jpeg');
    expect(outputFormatToMime('webp')).toBe('image/webp');
    expect(outputFormatToMime(undefined)).toBe('image/png');

    expect(mimeToOutputFormat('image/png; charset=binary')).toBe('png');
    expect(mimeToOutputFormat('image/jpeg')).toBe('jpeg');
    expect(mimeToOutputFormat('image/webp')).toBe('webp');
    expect(mimeToOutputFormat('image/gif')).toBeUndefined();
  });

  it('parses pixel dimensions, aspect ratios, and maps closest aspect ratios symmetrically', () => {
    expect(parsePixelDimensions('1536x1024')).toEqual({ width: 1536, height: 1024 });
    expect(parsePixelDimensions('wide')).toBeNull();
    expect(parseAspectRatio('16:9')).toEqual({ width: 16, height: 9 });
    expect(parseAspectRatio('0:1')).toBeNull();

    expect(closestAspectRatioForDimensions(1024, 1024, GEMINI_IMAGE_ASPECT_RATIOS)).toBe('1:1');
    expect(closestAspectRatioForDimensions(1536, 1024, GEMINI_IMAGE_ASPECT_RATIOS)).toBe('3:2');
    expect(closestAspectRatioForDimensions(1024, 1536, GEMINI_IMAGE_ASPECT_RATIOS)).toBe('2:3');
    expect(closestAspectRatioForDimensions(1792, 1024, GEMINI_IMAGE_ASPECT_RATIOS)).toBe('16:9');
    expect(closestAspectRatioForDimensions(1024, 1792, GEMINI_IMAGE_ASPECT_RATIOS)).toBe('9:16');

    expect(aspectRatioToStandardSize('1:1')).toEqual({ ok: true, value: '1024x1024' });
    expect(aspectRatioToStandardSize('16:9')).toEqual({ ok: true, value: '1536x1024' });
    expect(aspectRatioToStandardSize('9:16')).toEqual({ ok: true, value: '1024x1536' });
  });
});
