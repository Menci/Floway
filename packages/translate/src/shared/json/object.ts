import { rawJSON } from './raw-json.ts';
import type { IRJSONObject } from '../../ir/common/json.ts';
import { isJsonObject, parseJSONWithRawNumbers } from '@floway-dev/protocols/common';

export const isPlainJSONObject = (value: unknown): value is IRJSONObject => isJsonObject(value) && !rawJSON.isRawJSON(value);

export const requireJSONObject = (value: unknown): IRJSONObject => {
  if (!isPlainJSONObject(value)) throw new TypeError('Expected a JSON object');
  return value;
};

export const parseJSONObject = (text: string, parser: (text: string) => unknown = parseJSONWithRawNumbers): IRJSONObject => {
  const value = parser(text);
  if (!isPlainJSONObject(value)) throw new TypeError('Tool arguments require a JSON object');
  return value;
};

export const isCompleteJSONObject = (text: string): boolean => {
  try {
    return isPlainJSONObject(parseJSONWithRawNumbers(text));
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
};

export const sameJSONValue = (left: unknown, right: unknown): boolean => {
  if (left === right) return true;
  if (rawJSON.isRawJSON(left) || rawJSON.isRawJSON(right)) return JSON.stringify(left) === JSON.stringify(right);
  if (Array.isArray(left)) return Array.isArray(right) && left.length === right.length && left.every((value, index) => sameJSONValue(value, right[index]));
  if (!isPlainJSONObject(left) || !isPlainJSONObject(right)) return false;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every(key => Object.hasOwn(right, key) && sameJSONValue(left[key], right[key]));
};
