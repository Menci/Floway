import { isLazyText } from './lazy-text.ts';

export type JsonObject = Record<string, unknown>;

declare const RAW_JSON_NUMBER_BRAND: unique symbol;

// Intrinsic `JSON.rawJSON` number token rendered verbatim by `JSON.stringify`.
// Branded so plain `{ rawJSON }` objects cannot pass as intrinsic values.
// `toString` and `valueOf` are `never` to mirror the null-prototype runtime object.
// https://tc39.es/proposal-json-parse-with-source/#sec-json.rawjson
export interface RawJsonNumber {
  readonly [RAW_JSON_NUMBER_BRAND]: true;
  readonly rawJSON: string;
  readonly toString?: never;
  readonly valueOf?: never;
}

export type MaybeRaw<T extends number = number> = T | RawJsonNumber;

export interface RawJsonValue {
  readonly rawJSON: string;
}

const jsonWithRawNumbers = JSON as typeof JSON & {
  isRawJSON?: (value: unknown) => value is RawJsonValue;
  rawJSON: (text: string) => RawJsonValue;
};

const isJsonNumberToken = (text: string): boolean => {
  const first = text.charCodeAt(0);
  return first === 45 || (first >= 48 && first <= 57);
};

export const isRawJson = (value: unknown): value is RawJsonValue =>
  jsonWithRawNumbers.isRawJSON?.(value) === true;

export const rawJsonNumber = (text: string): RawJsonNumber => {
  const token = jsonWithRawNumbers.rawJSON(text);
  if (!isJsonNumberToken(token.rawJSON)) {
    throw new SyntaxError(`Expected a JSON number token, got ${token.rawJSON}`);
  }
  return token as RawJsonNumber;
};

export const isRawNumber = (value: unknown): value is RawJsonNumber =>
  isRawJson(value) && isJsonNumberToken(value.rawJSON);

export const isJsonNumber = (value: unknown): value is MaybeRaw<number> =>
  typeof value === 'number' || isRawNumber(value);

export const jsonNumberText = (value: MaybeRaw<number>): string =>
  isRawNumber(value) ? value.rawJSON : String(value);

const describeInvalidJsonNumber = (value: unknown): string =>
  isRawNumber(value)
    ? value.rawJSON
    : typeof value === 'object' && value !== null
      ? Object.prototype.toString.call(value)
      : String(value);

export const readFiniteJsonNumber = (value: unknown): number | undefined => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (isRawNumber(value)) {
    const parsed = Number(value.rawJSON);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
};

// Exact integer check for a valid JSON number token whose IEEE-754 `Number`
// value already satisfies `Number.isSafeInteger`: rejects underflow (`1e-400` -> 0)
// and sub-ULP fractions (`9007199254740991.4` -> 9007199254740991).
const isExactIntegerJsonToken = (source: string): boolean => {
  let i = source.charCodeAt(0) === 45 ? 1 : 0;
  const len = source.length;
  let digitCount = 0;
  let lastNonZeroIndex = -1;
  while (i < len) {
    const code = source.charCodeAt(i);
    if (code >= 48 && code <= 57) {
      if (code !== 48) lastNonZeroIndex = digitCount;
      digitCount += 1;
      i += 1;
    } else {
      break;
    }
  }

  let fracDigits = 0;
  if (i < len && source.charCodeAt(i) === 46) {
    i += 1;
    while (i < len) {
      const code = source.charCodeAt(i);
      if (code >= 48 && code <= 57) {
        if (code !== 48) lastNonZeroIndex = digitCount;
        digitCount += 1;
        fracDigits += 1;
        i += 1;
      } else {
        break;
      }
    }
  }

  if (lastNonZeroIndex === -1) return true;

  let exp = 0;
  if (i < len && (source.charCodeAt(i) === 101 || source.charCodeAt(i) === 69)) {
    exp = Number(source.slice(i + 1));
  }

  const trailingZeros = digitCount - 1 - lastNonZeroIndex;
  return exp - fracDigits + trailingZeros >= 0;
};

export const readSafeJsonInteger = (value: unknown): number | undefined => {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) ? (value === 0 ? 0 : value) : undefined;
  }
  if (isRawNumber(value)) {
    const parsed = Number(value.rawJSON);
    if (!Number.isSafeInteger(parsed) || !isExactIntegerJsonToken(value.rawJSON)) return undefined;
    return parsed === 0 ? 0 : parsed;
  }
  return undefined;
};

export const requireFiniteJsonNumber = (value: unknown, label: string): number => {
  const parsed = readFiniteJsonNumber(value);
  if (parsed === undefined) {
    throw new RangeError(`${label} must be a finite number: ${describeInvalidJsonNumber(value)}`);
  }
  return parsed;
};

export const requireSafeJsonInteger = (value: unknown, label: string): number => {
  const parsed = readSafeJsonInteger(value);
  if (parsed === undefined) {
    throw new RangeError(`${label} must be a safe integer: ${describeInvalidJsonNumber(value)}`);
  }
  return parsed;
};

export const requireNonNegativeSafeJsonInteger = (value: unknown, label: string): number => {
  const parsed = readSafeJsonInteger(value);
  if (parsed === undefined || parsed < 0) {
    throw new RangeError(`${label} must be a non-negative safe integer: ${describeInvalidJsonNumber(value)}`);
  }
  return parsed;
};

export const parseJsonNumber = (value: unknown, field: string): MaybeRaw<number> => {
  if (isRawNumber(value)) {
    if (!Number.isFinite(Number(value.rawJSON))) throw new Error(`${field} must be a finite number`);
    return value;
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`${field} must be a finite number`);
  return value;
};

const numberTokenNeedsRaw = (source: string, value: number): boolean =>
  value === 0 ? source !== '0' : (!Number.isFinite(value) || String(value) !== source);

export const parseJsonNumberToken = (source: string): MaybeRaw<number> => {
  const value = Number(source);
  return numberTokenNeedsRaw(source, value) ? rawJsonNumber(source) : value;
};

// Scans JSON text outside quoted strings (skipping strings via V8's SIMD
// `indexOf('"')`) to detect whether any number token requires `JSON.rawJSON`.
// Every <=15-digit decimal without `-0`, exponent, trailing fractional zero, or
// `< 1e-6` leading zeros round-trips identically through IEEE-754 double; only
// tokens outside that safe subset are verified with `Number`/`String`.
const hasRawNumberToken = (text: string): boolean => {
  const len = text.length;
  let i = 0;

  while (i < len) {
    const quote = text.indexOf('"', i);
    const segEnd = quote === -1 ? len : quote;
    let j = i;

    while (j < segEnd) {
      const code = text.charCodeAt(j);
      if (code === 45 || (code >= 48 && code <= 57)) {
        const start = j;
        const isNegative = code === 45;
        if (isNegative) j += 1;

        let intDigits = 0;
        const firstIntCode = j < segEnd ? text.charCodeAt(j) : 0;
        while (j < segEnd) {
          const next = text.charCodeAt(j);
          if (next >= 48 && next <= 57) {
            intDigits += 1;
            j += 1;
          } else {
            break;
          }
        }

        let fracDigits = 0;
        let leadingFracZeros = 0;
        let allFracZero = true;
        let lastFracCode = 0;
        if (j < segEnd && text.charCodeAt(j) === 46) {
          j += 1;
          while (j < segEnd) {
            const next = text.charCodeAt(j);
            if (next >= 48 && next <= 57) {
              fracDigits += 1;
              lastFracCode = next;
              if (next === 48) {
                if (allFracZero) leadingFracZeros += 1;
              } else {
                allFracZero = false;
              }
              j += 1;
            } else {
              break;
            }
          }
        }

        let hasExponent = false;
        if (j < segEnd) {
          const expCode = text.charCodeAt(j);
          if (expCode === 101 || expCode === 69) {
            hasExponent = true;
            j += 1;
            if (j < segEnd) {
              const signCode = text.charCodeAt(j);
              if (signCode === 43 || signCode === 45) j += 1;
            }
            while (j < segEnd) {
              const next = text.charCodeAt(j);
              if (next >= 48 && next <= 57) j += 1;
              else break;
            }
          }
        }

        const isNegZero = isNegative && firstIntCode === 48 && intDigits === 1 && allFracZero;
        const trailingFracZero = fracDigits > 0 && lastFracCode === 48;
        const subMicroDecimal = firstIntCode === 48 && intDigits === 1 && leadingFracZeros >= 6 && !allFracZero;
        const longDigits = intDigits + fracDigits >= 16;

        if (hasExponent || isNegZero || trailingFracZero || subMicroDecimal || longDigits) {
          const token = text.slice(start, j);
          if (numberTokenNeedsRaw(token, Number(token))) return true;
        }
      } else {
        j += 1;
      }
    }

    if (quote === -1) break;
    i = quote + 1;
    while (i < len) {
      const nextQuote = text.indexOf('"', i);
      if (nextQuote === -1) return false;
      if (text.charCodeAt(nextQuote - 1) !== 92) {
        i = nextQuote + 1;
        break;
      }
      let backslashes = 1;
      let cursor = nextQuote - 2;
      while (cursor >= i && text.charCodeAt(cursor) === 92) {
        backslashes += 1;
        cursor -= 1;
      }
      i = nextQuote + 1;
      if ((backslashes & 1) === 0) break;
    }
  }

  return false;
};

export const parseJSONWithRawNumbers = (text: string): unknown => {
  if (!hasRawNumberToken(text)) return JSON.parse(text);
  return JSON.parse(text, (_key: string, value: unknown, context?: { source: string }) => {
    if (typeof value === 'number' && numberTokenNeedsRaw(context!.source, value)) {
      return jsonWithRawNumbers.rawJSON(context!.source);
    }
    return value;
  });
};

/*
 * Derived from Anthropic's partial JSON parser (MIT), adapted to preserve source number tokens:
 * https://github.com/anthropics/anthropic-sdk-typescript/blob/2979ed5cef4b2f059b95af23e08728c01e588f86/src/_vendor/partial-json-parser/parser.ts
 * Copyright 2023 Anthropic, PBC.
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy of this software and
 * associated documentation files (the "Software"), to deal in the Software without restriction,
 * including without limitation the rights to use, copy, modify, merge, publish, distribute,
 * sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all copies or
 * substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT
 * NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
 * NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM,
 * DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT
 * OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
 */
type PartialJSONToken = {
  type: 'brace' | 'paren' | 'separator' | 'delimiter' | 'string' | 'number' | 'name';
  value: string;
  unterminated?: boolean;
};

const tokenizePartialJSON = (input: string): PartialJSONToken[] => {
  const tokens: PartialJSONToken[] = [];
  let current = 0;

  while (current < input.length) {
    let char = input[current];
    if (char === '\\') {
      current++;
      continue;
    }

    if (char === '{' || char === '}') {
      tokens.push({ type: 'brace', value: char });
      current++;
      continue;
    }
    if (char === '[' || char === ']') {
      tokens.push({ type: 'paren', value: char });
      current++;
      continue;
    }
    if (char === ':' || char === ',') {
      tokens.push({ type: char === ':' ? 'separator' : 'delimiter', value: char });
      current++;
      continue;
    }

    if (char === '"') {
      const start = current + 1;
      let end = start;
      while (true) {
        end = input.indexOf('"', end);
        if (end === -1) {
          current = input.length;
          break;
        }

        let backslashes = 0;
        for (let index = end - 1; index >= start && input[index] === '\\'; index--) backslashes++;
        if (backslashes % 2 === 0) {
          tokens.push({ type: 'string', value: input.slice(start, end) });
          current = end + 1;
          break;
        }
        end++;
      }
      continue;
    }

    if (char !== undefined && /\s/.test(char)) {
      current++;
      continue;
    }

    if ((char !== undefined && /[0-9]/.test(char)) || char === '-' || char === '.') {
      let value = '';
      if (char === '-') {
        value += char;
        char = input[++current];
      }
      while (
        char !== undefined
        && (/[0-9]/.test(char)
          || char === '.'
          || char === 'e'
          || char === 'E'
          || ((char === '-' || char === '+') && (value.endsWith('e') || value.endsWith('E'))))
      ) {
        value += char;
        char = input[++current];
      }
      tokens.push({ type: 'number', value, unterminated: current === input.length });
      continue;
    }

    if (char !== undefined && /[a-z]/i.test(char)) {
      let value = '';
      while (char !== undefined && /[a-z]/i.test(char)) {
        value += char;
        char = input[++current];
      }
      if (value === 'true' || value === 'false' || value === 'null') {
        tokens.push({ type: 'name', value });
      } else {
        current++;
      }
      continue;
    }

    current++;
  }

  return tokens;
};

const stripIncompleteJSONSuffix = (tokens: PartialJSONToken[]): PartialJSONToken[] => {
  const openBrackets: string[] = [];
  for (const token of tokens) {
    if (token.type !== 'brace' && token.type !== 'paren') continue;
    if (token.value === '{' || token.value === '[') openBrackets.push(token.value);
    else openBrackets.pop();
  }

  const innermostOpenBracket = openBrackets.at(-1);
  const completeNumber = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][-+]?[0-9]+)?$/;
  let length = tokens.length;
  while (length > 0) {
    const last = tokens[length - 1]!;
    if (last.type === 'separator') {
      length--;
      continue;
    }
    if (last.type === 'number' && (last.unterminated || !completeNumber.test(last.value))) {
      length--;
      continue;
    }
    if (last.type === 'string') {
      const previous = tokens[length - 2];
      if (
        innermostOpenBracket === '{'
        && (previous?.type === 'delimiter' || previous?.type === 'brace' && previous.value === '{')
      ) {
        length--;
        continue;
      }
    }
    if (last.type === 'delimiter') length--;
    break;
  }
  return tokens.slice(0, length);
};

const closeOpenJSONContainers = (tokens: PartialJSONToken[]): PartialJSONToken[] => {
  const closers: string[] = [];
  for (const token of tokens) {
    if (token.type !== 'brace' && token.type !== 'paren') continue;
    if (token.value === '{') closers.push('}');
    else if (token.value === '[') closers.push(']');
    else closers.splice(closers.lastIndexOf(token.value), 1);
  }
  return [
    ...tokens,
    ...closers.toReversed().map((value): PartialJSONToken => ({
      type: value === '}' ? 'brace' : 'paren',
      value,
    })),
  ];
};

const generateJSONFromTokens = (tokens: PartialJSONToken[]): string => tokens
  .map(token => token.type === 'string' ? `"${token.value}"` : token.value)
  .join('');

export const parsePartialJSONWithRawNumbers = (text: string): unknown => parseJSONWithRawNumbers(
  generateJSONFromTokens(closeOpenJSONContainers(stripIncompleteJSONSuffix(tokenizePartialJSON(text)))),
);

export const jsonInteger = (value: bigint): MaybeRaw<number> => {
  const source = value.toString();
  const number = Number(value);
  return numberTokenNeedsRaw(source, number) ? jsonWithRawNumbers.rawJSON(source) as RawJsonNumber : number;
};

export const isJsonObject = (value: unknown): value is JsonObject =>
  typeof value === 'object'
  && value !== null
  && !Array.isArray(value)
  && !isLazyText(value)
  && jsonWithRawNumbers.isRawJSON?.(value) !== true;

// Deep-clones JSON arrays and plain objects while preserving immutable
// `LazyText` and `JSON.rawJSON` leaves by identity (`structuredClone` strips
// Symbol brands and throws `DataCloneError` on `JSON.rawJSON`).
export const cloneJsonValue = <T>(value: T): T => {
  if (Array.isArray(value)) return value.map(cloneJsonValue) as T;
  if (!isJsonObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    out[key] = cloneJsonValue(value[key]);
  }
  return out as T;
};
