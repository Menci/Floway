import { TranslateInputException } from './input-error.ts';
import type { IRInputCustomToolFormat } from '../ir/input/types.ts';
import { buildCustomToolInputSchema as buildWrappedCustomToolInputSchema, unwrapCustomToolInput } from '@floway-dev/protocols/common';

export const requireKnownCustomToolFormat = (format: IRInputCustomToolFormat | undefined): Exclude<IRInputCustomToolFormat, { type: 'unrecognized' }> | undefined => {
  if (format?.type === 'unrecognized') throw new TranslateInputException('Cannot translate an unrecognized custom tool format.');
  return format;
};

export const buildCustomToolInputSchema = (format?: IRInputCustomToolFormat): Record<string, unknown> & { type: 'object' } =>
  buildWrappedCustomToolInputSchema(requireKnownCustomToolFormat(format));

export { unwrapCustomToolInput };
