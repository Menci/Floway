import {
  concatTextValues,
  isTextValueNonEmpty,
  readFiniteJsonNumber,
  type MaybeRaw,
  type TextValue,
} from '@floway-dev/json-shared';

export const formatCacheBustMarker = (): string => `[cache-bust:${crypto.randomUUID()}]`;

export const prependCacheBustLine = <TText extends TextValue>(text: TText): TText =>
  concatTextValues(formatCacheBustMarker(), '\n', text) as TText;

export const joinTextValues = <TText extends TextValue>(left: TText, right: TText): TText => {
  if (!isTextValueNonEmpty(left)) return right;
  if (!isTextValueNonEmpty(right)) return left;
  return concatTextValues(left, '\n\n', right) as TText;
};

// Raises an explicitly provided finite output token ceiling to `minMaxTokens`
// when below the floor, returning `undefined` when the field is absent or
// already meets the floor.
export const clampMinMaxTokens = (
  current: MaybeRaw<number> | null | undefined,
  minMaxTokens: number,
): number | undefined => {
  if (minMaxTokens <= 0) return undefined;
  const parsed = readFiniteJsonNumber(current);
  if (parsed === undefined || parsed >= minMaxTokens) return undefined;
  return minMaxTokens;
};
