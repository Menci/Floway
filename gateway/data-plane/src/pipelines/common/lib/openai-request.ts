import type { InboundHttpRequestBody } from '../space.ts';
import { isJsonObject } from '@floway-dev/json-shared';
import { openaiErrorBody } from '@floway-dev/protocols/common';

const reject = (message: string) => ({ error: openaiErrorBody(message) });

export const parseOpenAIModelBody = (
  body: InboundHttpRequestBody,
  label: string,
  validate?: (value: Record<string, unknown>) => ReturnType<typeof reject> | undefined,
) => {
  if (body.kind !== 'json') return reject(`${label} request body must be valid JSON.`);
  if (!isJsonObject(body.value)) return reject(`${label} request body must be an object.`);
  const failure = validate?.(body.value);
  if (failure) return failure;
  if (typeof body.value.model !== 'string' || body.value.model.length === 0) return reject(`${label} request body must include a model string.`);
  const { model, ...payload } = body.value;
  return { modelId: model, payload };
};
