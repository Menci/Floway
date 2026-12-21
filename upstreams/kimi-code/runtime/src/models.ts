import { assertKimiCodeUpstreamRecord, type KimiCodeUpstreamConfig } from './config.ts';
import { KIMI_CODE_DEFAULT_OPTIONS } from './defaults.ts';
import { kimiCodeFetch } from './fetch.ts';
import type { KimiCodeUpstreamData } from './model-selection.ts';
import { pricingForKimiCodePublicModelId } from './pricing.ts';
import { kimiCodeModelLabel, parseKimiCodeModelName, publicKimiCodeModelId } from './public-model-id.ts';
import { number, object, string } from './validation.ts';
import type { Fetcher } from '@floway-dev/http';
import { fetchUpstreamModels, resolveEffectiveOptions, UpstreamModelsUnavailableError, type UpstreamGetModelsOptions, type UpstreamModel, type UpstreamOptionValues, type UpstreamRecord } from '@floway-dev/upstream';

// Capability and effort metadata are authoritative; display names establish
// public presentation ids and model-version identity. Only catalog ids are
// sent upstream: documentation describes a mistyped-id fallback to K2.8 Preview
// without thinking. In observed chat generation, a nonexistent kimi- id succeeded
// and echoed the id, while a nonexistent k3- id was rejected. count_tokens
// accepted both.
// https://www.kimi.com/code/docs/en/kimi-code/models.html
// https://github.com/MoonshotAI/kimi-cli/blob/9ab1286b8fe4e6bcd116949a27ce5e0ac3389c82/src/kimi_cli/auth/platforms.py#L27-L50
// We withhold context-capped variants as a catalog presentation policy. The
// documented 256K variant differs in context and quota cost; hiding it is not
// a claim that its billing or capabilities equal the uncapped model.
// https://www.kimi.com/code/docs/en/kimi-code/models.html
const isContextCappedVariant = (publicId: string): boolean => publicId.endsWith('-256k');

const projectCatalog = (value: unknown, options: UpstreamOptionValues): UpstreamModel[] => {
  const body = object(value, 'Kimi Code models');
  if (!Array.isArray(body.data)) throw new TypeError('Kimi Code models.data must be an array');
  const models = body.data.flatMap(value => {
    const raw = object(value, 'Kimi Code model');
    const upstreamModelId = string(raw.id, 'Kimi Code model.id');
    const displayName = string(raw.display_name, 'Kimi Code model.display_name');
    const id = publicKimiCodeModelId(upstreamModelId, displayName);
    if (id === null) {
      console.warn('Skipping Kimi Code model with an unrecognized display name:', upstreamModelId, displayName);
      return [];
    }
    if (isContextCappedVariant(id)) return [];
    const modalities: NonNullable<NonNullable<UpstreamModel['generation']>['modalities']> = { input: raw.supports_image_in === true ? ['text', 'image'] : ['text'], output: ['text'] };
    const generation: NonNullable<UpstreamModel['generation']> = { modalities };
    if (raw.supports_reasoning === true && raw.think_efforts !== undefined) {
      const efforts = object(raw.think_efforts, 'Kimi Code think_efforts');
      if (efforts.support === true) {
        if (!Array.isArray(efforts.valid_efforts)) throw new TypeError('Kimi Code valid_efforts must be an array');
        const rawSupported = efforts.valid_efforts.map(value => string(value, 'Kimi Code effort'));
        const rawDefault = string(efforts.default_effort, 'Kimi Code default_effort');
        if (!rawSupported.includes(rawDefault)) throw new TypeError('Kimi Code default_effort must belong to valid_efforts');
        const hasNoneEffort = rawSupported.includes('none');
        const supported = rawSupported.filter(effort => effort !== 'none');
        if (supported.length > 0) {
          const defaultEffort = rawDefault === 'none' ? supported[0]! : rawDefault;
          const canDisable = raw.supports_thinking_type !== 'only' || hasNoneEffort;
          generation.reasoning = {
            effort: { supported, default: defaultEffort },
            ...(canDisable ? { can_disable: true } : {}),
          };
        }
      }
    }
    const upstreamData: KimiCodeUpstreamData = upstreamModelId.endsWith('-highspeed') ? { fastModelId: upstreamModelId } : { standardModelId: upstreamModelId };
    return {
      id,
      upstreamModelId,
      display_name: displayName,
      ...(raw.created !== undefined ? { created: number(raw.created, 'Kimi Code model.created') } : {}),
      owned_by: 'kimi',
      limits: { max_context_window_tokens: number(raw.context_length, 'Kimi Code model.context_length') },
      kind: 'generation',
      endpoints: { openaiChatCompletions: {}, openaiResponses: {}, anthropicMessages: {} },
      // The catalog has no standard-speed K2.7 Code: its sole Highspeed row
      // remains honest under a speed-free public id only with a fast selector.
      // https://www.kimi.com/code/docs/en/kimi-code/models.html
      upstreamData,
      options,
      generation: { ...generation, modalities },
      opaqueBlobCompatibilityScope: { bindToUpstream: true },
    } satisfies UpstreamModel;
  });
  const standardByPublicId = new Map(models.filter(model => model.upstreamData.standardModelId !== undefined).map(model => [model.id, model]));
  const fastByBaseId = new Map<string, (typeof models)[number]>();
  for (const model of models) {
    // The suffix alone is not model identity: kimi-for-coding is K2.8 Preview,
    // but kimi-for-coding-highspeed is K2.7 Code. Pair only matching versions,
    // or a fast request would silently switch the model generation.
    // https://www.kimi.com/code/docs/en/kimi-code/models.html
    if (model.upstreamData.fastModelId === undefined) continue;
    const base = standardByPublicId.get(model.id);
    const name = parseKimiCodeModelName(model.display_name);
    const baseName = base === undefined ? null : parseKimiCodeModelName(base.display_name);
    if (base !== undefined && name !== null && baseName !== null && name.version === baseName.version && name.family === baseName.family) fastByBaseId.set(base.upstreamModelId, model);
  }
  const fastIds = new Set([...fastByBaseId.values()].map(model => model.upstreamModelId));
  const families = models.filter(model => !fastIds.has(model.upstreamModelId)).map(base => {
    const fast = fastByBaseId.get(base.upstreamModelId);
    if (fast === undefined) return base;
    return {
      ...base,
      limits: { max_context_window_tokens: Math.min(base.limits.max_context_window_tokens, fast.limits.max_context_window_tokens) },
      generation: {
        ...base.generation,
        modalities: {
          input: base.generation.modalities.input.filter(modality => fast.generation.modalities.input.includes(modality)),
          output: base.generation.modalities.output.filter(modality => fast.generation.modalities.output.includes(modality)),
        },
      },
      upstreamData: { standardModelId: base.upstreamModelId, fastModelId: fast.upstreamModelId } satisfies KimiCodeUpstreamData,
    };
  });
  const publicIds = new Set<string>();
  for (const family of families) {
    if (publicIds.has(family.id)) throw new TypeError(`Kimi Code catalog contains conflicting model families: ${family.id}`);
    publicIds.add(family.id);
  }
  if (families.length === 0) throw new TypeError('Kimi Code catalog contains no publishable models');
  return families.map(model => {
    const pricing = pricingForKimiCodePublicModelId(model.id);
    return { ...model, display_name: kimiCodeModelLabel(model.display_name), ...(pricing === null ? {} : { pricing }) };
  });
};

export const fetchKimiCodeModels = (config: KimiCodeUpstreamConfig, fetcher: Fetcher, options: UpstreamOptionValues): Promise<UpstreamModel[]> =>
  fetchUpstreamModels(
    () => kimiCodeFetch(config, '/models', { method: 'GET' }, fetcher),
    value => {
      try {
        return projectCatalog(value, options);
      } catch (cause) {
        throw new UpstreamModelsUnavailableError(null, cause);
      }
    },
  );

export const getKimiCodeModels = (record: UpstreamRecord, { fetcher }: UpstreamGetModelsOptions): Promise<UpstreamModel[]> => {
  const { config } = assertKimiCodeUpstreamRecord(record);
  const options = resolveEffectiveOptions(KIMI_CODE_DEFAULT_OPTIONS, [record.optionOverrides]);
  return fetchKimiCodeModels(config, fetcher, options);
};
