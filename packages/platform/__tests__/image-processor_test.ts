import { expect, test, vi } from 'vitest';

import { compressBytesToWebp, fitWithin, type ImageProcessor } from '../src/image-processor.ts';

test('fitWithin picks the most restrictive of multiple caps', () => {
  // long-edge cap to 2048 -> 2048x1024; short-edge cap 768 -> 1536x768.
  // Short edge wins.
  expect(
    fitWithin({ width: 4000, height: 2000 }, { maxLongEdge: 2048, maxShortEdge: 768 }),
  ).toEqual({ width: 1536, height: 768 });
});

test('compressBytesToWebp delegates to the explicitly supplied ImageProcessor', async () => {
  const input = new Uint8Array([1, 2, 3, 4]);
  const output = new Uint8Array([9, 8, 7]);
  const compressToWebp = vi.fn<ImageProcessor['compressToWebp']>(async () => output);
  const result = await compressBytesToWebp(input, dims => dims, { compressToWebp });
  expect(result).toBe(output);
  expect(compressToWebp).toHaveBeenCalledWith(input, null);
});
