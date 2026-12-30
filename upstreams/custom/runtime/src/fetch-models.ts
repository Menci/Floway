// Custom-upstream /models response parser. Permissively accepts the shapes our
// `custom` provider needs to interoperate with:
//   1. OpenAI:       { object: 'list', data: [{ id, object?, owned_by?, created? }],
//                      has_more?, first_id?, last_id? }
//   2. Anthropic:    { data: [{ type: 'model', id, display_name?, created_at? }],
//                      has_more, first_id, last_id }     (no top-level `object`)
//   3. OpenAI/Anthropic superset with optional display_name, created_at,
//      limits, pricing, kind on the model and a `data` array on the container.
//   4. Gemini:       { models: [{ name: 'models/{id}', displayName?,
//                      supportedGenerationMethods?, inputTokenLimit?,
//                      outputTokenLimit? }], nextPageToken? }
//
// A model is admitted if it has a string `id` (Gemini spells it inside
// `name`); everything else is best-effort metadata. The container is admitted
// if `data` or `models` is an array. Paginated listings follow Gemini's
// `nextPageToken` (`pageToken`), Anthropic's `has_more` + `last_id`
// (`after_id`), and OpenAI's `has_more` + `last_id` / trailing item `id`
// (`after`) until the catalog is complete.

import type { CustomAuthStyle, CustomUpstreamConfig } from './config.ts';
import { customFetchModels, type CustomModelsPageCursor } from './fetch.ts';
import type { Fetcher } from '@floway-dev/http';
import {
  BILLING_METRICS,
  type BillingMetric,
  canonicalizePricingSelector,
  type ModelPricing,
  parseNonNegativeDecimalString,
  type PriceVector,
  type PricingSelector,
  validateModelPricing,
} from '@floway-dev/pricing';
import {
  fetchUpstreamModels,
  generationField,
  type GenerationModelInfo,
  opaqueBlobCompatibilityScopeField,
  UpstreamModelsUnavailableError,
} from '@floway-dev/upstream';
import type { ModelKind, OpaqueBlobCompatibilityScope } from '@floway-dev/upstream-shared';

export interface CustomRawModel {
  id: string;
  // OpenAI uses `created` (unix seconds). Anthropic uses `created_at`
  // (ISO-8601). We carry both and let the projection step decide.
  created?: number;
  created_at?: string;
  display_name?: string;
  // Non-standard OpenAI-compat alternative for the display name.
  name?: string;
  owned_by?: string;
  // Optional superset fields, absent on minimal OpenAI-compat upstreams.
  limits?: {
    max_output_tokens?: number;
    max_context_window_tokens?: number;
    max_prompt_tokens?: number;
  };
  pricing?: ModelPricing;
  // Optional ModelKind published by Floway-shaped upstreams; absent on plain
  // OpenAI-compat upstreams.
  kind?: ModelKind;
  // Optional generation metadata from Floway-shaped upstreams; absent on plain
  // OpenAI-compat upstreams.
  generation?: GenerationModelInfo;
  opaqueBlobCompatibilityScope?: OpaqueBlobCompatibilityScope;
}

export interface CustomModelsResponse {
  data: CustomRawModel[];
  // Parallel to `data`: populated in memory only when `captureRawItems` is
  // enabled (set by `custom` refresh when metadata providers are configured).
  // Never persisted onto `UpstreamModel` or `UpstreamModelConfig`.
  rawItems?: unknown[];
}

export interface FetchCustomModelsOptions {
  readonly captureRawItems?: boolean;
  readonly signal?: AbortSignal | undefined;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

const optionalNumberField = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);

const optionalStringField = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined);

const parseLimits = (model: Record<string, unknown>): CustomRawModel['limits'] => {
  const native = isRecord(model.limits) ? model.limits : {};
  const limit = isRecord(model.limit) && optionalNumberField(model.limit.context) !== undefined ? model.limit : {};
  const limits: NonNullable<CustomRawModel['limits']> = {};
  const max_output_tokens = optionalNumberField(native.max_output_tokens) ?? optionalNumberField(limit.output);
  if (max_output_tokens !== undefined) limits.max_output_tokens = max_output_tokens;
  const max_context_window_tokens = optionalNumberField(native.max_context_window_tokens) ?? optionalNumberField(limit.context);
  if (max_context_window_tokens !== undefined) limits.max_context_window_tokens = max_context_window_tokens;
  const max_prompt_tokens = optionalNumberField(native.max_prompt_tokens) ?? optionalNumberField(limit.input);
  if (max_prompt_tokens !== undefined) limits.max_prompt_tokens = max_prompt_tokens;
  return Object.keys(limits).length > 0 ? limits : undefined;
};

const parsePricing = (value: unknown): ModelPricing | undefined => {
  // Pricing is best-effort catalog metadata: malformed pricing omits only the pricing
  // block, never the enclosing model or the rest of the catalog.
  if (!isRecord(value) || !Array.isArray(value.entries)) return undefined;
  try {
    if (Object.keys(value).some(key => key !== 'entries')) throw new TypeError('Malformed pricing block');
    const entries: ModelPricing['entries'][number][] = [];
    for (const rawEntry of value.entries) {
      if (!isRecord(rawEntry) || !isRecord(rawEntry.rates)) throw new TypeError('Malformed pricing entry');
      if (Object.keys(rawEntry).some(key => key !== 'selector' && key !== 'rates')) throw new TypeError('Malformed pricing entry');
      if (Object.keys(rawEntry.rates).some(key => !BILLING_METRICS.includes(key as BillingMetric))) throw new TypeError('Malformed pricing rates');
      const rates: PriceVector = {};
      for (const metric of BILLING_METRICS) {
        const rawRate = rawEntry.rates[metric];
        if (rawRate === undefined) continue;
        rates[metric] = parseNonNegativeDecimalString(rawRate, `pricing rate ${metric}`);
      }
      if (Object.keys(rates).length === 0) throw new TypeError('Pricing entry has no recognized rates');
      if (rawEntry.selector !== undefined && !isRecord(rawEntry.selector)) throw new TypeError('Malformed pricing selector');
      const selector = canonicalizePricingSelector(rawEntry.selector as PricingSelector | undefined);
      entries.push({ ...(Object.keys(selector).length > 0 ? { selector } : {}), rates });
    }
    if (entries.length === 0) return undefined;
    const pricing = { entries };
    validateModelPricing(pricing);
    return pricing;
  } catch {
    return undefined;
  }
};

const parseKind = (value: unknown): ModelKind | undefined => {
  if (value === 'generation' || value === 'embedding' || value === 'rerank' || value === 'transcription' || value === 'speech' || value === 'decision') return value;
  return undefined;
};

const parseRawModel = (value: unknown): CustomRawModel | null => {
  if (!isRecord(value)) return null;
  if (typeof value.id !== 'string' || value.id === '') return null;
  const model: CustomRawModel = { id: value.id };
  const created = optionalNumberField(value.created);
  if (created !== undefined) model.created = created;
  const created_at = optionalStringField(value.created_at);
  if (created_at !== undefined) model.created_at = created_at;
  const display_name = optionalStringField(value.display_name);
  if (display_name !== undefined) model.display_name = display_name;
  const name = optionalStringField(value.name);
  if (name !== undefined) model.name = name;
  const owned_by = optionalStringField(value.owned_by);
  if (owned_by !== undefined) model.owned_by = owned_by;
  const limits = parseLimits(value);
  if (limits !== undefined) model.limits = limits;
  const pricing = parsePricing(value.pricing);
  if (pricing !== undefined) model.pricing = pricing;
  const kind = parseKind(value.kind);
  if (kind !== undefined) model.kind = kind;
  // Attempt to parse generation metadata; silently skip on malformed data.
  try {
    const generation = generationField(value.generation, `${value.id}.generation`);
    if (generation !== undefined) model.generation = generation;
  } catch { /* skip */ }
  try {
    const scope = opaqueBlobCompatibilityScopeField(value.opaqueBlobCompatibilityScope, `${value.id}.opaqueBlobCompatibilityScope`);
    if (scope !== undefined) model.opaqueBlobCompatibilityScope = scope;
  } catch { /* skip */ }
  return model;
};

// Gemini's catalog names a model `models/{id}` and publishes its context
// window as separate input/output limits rather than a context size.
// https://ai.google.dev/api/models#Model
const parseGeminiModel = (value: unknown): CustomRawModel | null => {
  if (!isRecord(value) || typeof value.name !== 'string') return null;
  const id = value.name.replace(/^models\//, '');
  if (id === '') return null;
  const model: CustomRawModel = { id };
  const displayName = optionalStringField(value.displayName);
  if (displayName !== undefined) model.display_name = displayName;
  const inputTokenLimit = optionalNumberField(value.inputTokenLimit);
  const outputTokenLimit = optionalNumberField(value.outputTokenLimit);
  if (inputTokenLimit !== undefined || outputTokenLimit !== undefined) {
    model.limits = {
      ...(inputTokenLimit !== undefined ? { max_prompt_tokens: inputTokenLimit, max_context_window_tokens: inputTokenLimit } : {}),
      ...(outputTokenLimit !== undefined ? { max_output_tokens: outputTokenLimit } : {}),
    };
  }
  // Only models that advertise generateContent can serve generation routes.
  if (Array.isArray(value.supportedGenerationMethods)
    && !value.supportedGenerationMethods.includes('generateContent')) return null;
  return model;
};

// Bound pagination so a misbehaving upstream cannot keep the catalog refresh
// looping indefinitely. Even at Anthropic's default page size of 20 models,
// 100 pages accommodates 2,000 models.
const MAX_MODELS_PAGES = 100;

interface CustomModelsPage extends CustomModelsResponse {
  nextCursor?: CustomModelsPageCursor;
}

// OpenAI list envelopes declare `object: "list"` and paginate with `after`;
// Anthropic `/v1/models` omits `object` and paginates with `after_id`.
// https://docs.anthropic.com/en/api/models-list
// https://github.com/anthropics/anthropic-sdk-typescript/blob/36669d1d1fb1e2fc17c687b97b3cf6291d5ee919/src/core/pagination.ts#L172-L217
// https://platform.openai.com/docs/api-reference/models/list
// https://github.com/openai/openai-node/blob/cfaf336ad1288a2bd5f656a32d595926f117fa05/src/core/pagination.ts#L160-L248
const cursorParamForDataPage = (
  value: Record<string, unknown>,
  authStyle: CustomAuthStyle,
): 'after_id' | 'after' => {
  if (value.object === 'list') return 'after';
  if (authStyle === 'x-api-key' || 'first_id' in value || 'last_id' in value) return 'after_id';
  return 'after';
};

const parseCustomModelsPage = (
  value: unknown,
  authStyle: CustomAuthStyle,
  captureRawItems: boolean,
): CustomModelsPage | null => {
  if (!isRecord(value)) return null;
  if (Array.isArray(value.models)) {
    const data: CustomRawModel[] = [];
    const rawItems: unknown[] | undefined = captureRawItems ? [] : undefined;
    for (const item of value.models) {
      const model = parseGeminiModel(item);
      if (model) {
        data.push(model);
        rawItems?.push(item);
      }
    }
    // `models.list` returns 50 models per page unless asked otherwise and
    // marks a continuation with `nextPageToken`.
    // https://ai.google.dev/api/models#method:-models.list
    const nextPageToken = optionalStringField(value.nextPageToken);
    return {
      data,
      ...(rawItems !== undefined ? { rawItems } : {}),
      ...(nextPageToken !== undefined ? { nextCursor: { param: 'pageToken' as const, value: nextPageToken } } : {}),
    };
  }
  if (!Array.isArray(value.data)) return null;
  const data: CustomRawModel[] = [];
  const rawItems: unknown[] | undefined = captureRawItems ? [] : undefined;
  for (const item of value.data) {
    const model = parseRawModel(item);
    if (model) {
      data.push(model);
      rawItems?.push(item);
    }
  }
  if (value.has_more !== true || value.data.length === 0) {
    return rawItems !== undefined ? { data, rawItems } : { data };
  }
  const cursorValue = optionalStringField(value.last_id) ?? data.at(-1)?.id;
  if (cursorValue === undefined) {
    return rawItems !== undefined ? { data, rawItems } : { data };
  }
  return {
    data,
    ...(rawItems !== undefined ? { rawItems } : {}),
    nextCursor: { param: cursorParamForDataPage(value, authStyle), value: cursorValue },
  };
};

export const fetchCustomModels = async (
  config: CustomUpstreamConfig,
  fetcher: Fetcher,
  options: FetchCustomModelsOptions = {},
): Promise<CustomModelsResponse> => {
  const { captureRawItems = false, signal } = options;
  const data: CustomRawModel[] = [];
  const rawItems: unknown[] | undefined = captureRawItems ? [] : undefined;
  const seenModelIds = new Set<string>();
  const seenCursors = new Set<string>();
  let cursor: CustomModelsPageCursor | undefined;
  let pagesFetched = 0;

  do {
    if (pagesFetched >= MAX_MODELS_PAGES) {
      throw new UpstreamModelsUnavailableError(
        null,
        new Error(`Upstream /models pagination exceeded ${MAX_MODELS_PAGES} pages`),
      );
    }
    pagesFetched += 1;
    const page = await fetchUpstreamModels(
      () => customFetchModels(
        config,
        { method: 'GET', signal },
        fetcher,
        cursor,
      ),
      value => parseCustomModelsPage(value, config.modelsFetch.authStyle, captureRawItems),
    );
    for (let index = 0; index < page.data.length; index++) {
      const model = page.data[index]!;
      if (seenModelIds.has(model.id)) continue;
      seenModelIds.add(model.id);
      data.push(model);
      if (rawItems !== undefined) rawItems.push(page.rawItems![index]);
    }
    cursor = page.nextCursor;
    if (cursor !== undefined) {
      const cursorKey = `${cursor.param}\0${cursor.value}`;
      if (seenCursors.has(cursorKey)) {
        throw new UpstreamModelsUnavailableError(
          null,
          new Error(`Upstream /models pagination repeated cursor ${cursor.param}=${cursor.value}`),
        );
      }
      seenCursors.add(cursorKey);
    }
  } while (cursor !== undefined);

  return rawItems !== undefined ? { data, rawItems } : { data };
};
