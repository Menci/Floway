import type { TextValue } from '@floway-dev/json-shared';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import type { UpstreamKind, UpstreamModel, UpstreamOptionValues } from '@floway-dev/upstream';

// Codex serializes `ReasoningEffort::Persistent` onto the Responses wire as `"disabled"`.
// https://github.com/openai/codex/blob/rust-v0.177.0/codex-rs/protocol/src/openai_models/reasoning_effort.rs#L36-L37
export const CODEX_PERSISTENT_WIRE_EFFORT = 'disabled';

const META_OR_PERSISTENT_EFFORTS: ReadonlySet<string> = new Set([
  'ultra',
  'persistent',
  CODEX_PERSISTENT_WIRE_EFFORT,
]);

const NON_THINKING_OR_META_EFFORTS: ReadonlySet<string> = new Set([
  'none',
  'ultra',
  'persistent',
  CODEX_PERSISTENT_WIRE_EFFORT,
]);

// ChatGPT records whether a catalog model accepts Codex Persistent's `"disabled"`
// wire effort inside `upstreamData` so client-only presets stay off the public
// reasoning-effort list.
// https://github.com/openai/codex/blob/rust-v0.177.0/codex-rs/protocol/src/openai_models/reasoning_effort.rs#L36-L37
export const readChatGPTSupportsDisabledReasoning = (
  upstreamKind: UpstreamKind,
  upstreamData: unknown,
): boolean | undefined => {
  if (upstreamKind !== 'chatgpt') return undefined;
  if (typeof upstreamData !== 'object' || upstreamData === null || !('supportsDisabledReasoning' in upstreamData)) return undefined;
  if (typeof upstreamData.supportsDisabledReasoning !== 'boolean') throw new TypeError('Invalid supportsDisabledReasoning flag');
  return upstreamData.supportsDisabledReasoning;
};

export const modelSupportsNativePersistent = (
  upstreamKind: UpstreamKind,
  model: Pick<UpstreamModel, 'endpoints' | 'generation' | 'upstreamData'>,
): boolean =>
  model.endpoints.openaiResponses !== undefined && (
    readChatGPTSupportsDisabledReasoning(upstreamKind, model.upstreamData) === true
    || model.generation?.reasoning?.effort?.supported.includes(CODEX_PERSISTENT_WIRE_EFFORT) === true
    || model.generation?.reasoning?.effort?.supported.includes('persistent') === true
  );

const stripReasoningEffort = <TText extends TextValue>(
  payload: CanonicalOpenAIResponsesPayload<TText>,
): CanonicalOpenAIResponsesPayload<TText> => {
  if (payload.reasoning?.effort === undefined) return payload;
  const { effort: _effort, ...restReasoning } = payload.reasoning;
  if (Object.keys(restReasoning).length === 0) {
    const { reasoning: _reasoning, ...restPayload } = payload;
    return restPayload;
  }
  return { ...payload, reasoning: restReasoning };
};

const modelDefaultWireEffort = (model: Pick<UpstreamModel, 'generation'>): string | undefined => {
  const modelDefault = model.generation?.reasoning?.effort?.default;
  return modelDefault !== undefined && !META_OR_PERSISTENT_EFFORTS.has(modelDefault) ? modelDefault : undefined;
};

// Matches Codex `/models` Ultra fallback (`synthesize.ts`): effort lists are
// ordered from lowest to highest, so the last thinking effort is highest.
const modelHighestThinkingEffort = (model: Pick<UpstreamModel, 'generation'>): string | undefined =>
  model.generation?.reasoning?.effort?.supported.findLast(effort => !NON_THINKING_OR_META_EFFORTS.has(effort));

export const remapPersistentReasoningEffort = <TText extends TextValue>(
  payload: CanonicalOpenAIResponsesPayload<TText>,
  upstreamKind: UpstreamKind,
  model: Pick<UpstreamModel, 'endpoints' | 'generation' | 'upstreamData'> & {
    readonly options: {
      readonly openaiResponsesPersistentEffort?: UpstreamOptionValues['openaiResponsesPersistentEffort'];
    };
  },
): CanonicalOpenAIResponsesPayload<TText> => {
  if (payload.reasoning?.effort !== CODEX_PERSISTENT_WIRE_EFFORT) return payload;
  if (modelSupportsNativePersistent(upstreamKind, model)) return payload;

  // Pre-revision-39 cached model rows can omit this option until refreshed.
  const configured = model.options.openaiResponsesPersistentEffort;
  if (configured === undefined) return payload;
  if ('preset' in configured) {
    if (configured.preset === 'off') return payload;
    const mappedEffort = configured.preset === 'default'
      ? modelDefaultWireEffort(model)
      : (modelHighestThinkingEffort(model) ?? modelDefaultWireEffort(model));
    if (mappedEffort === undefined) return stripReasoningEffort(payload);
    return {
      ...payload,
      reasoning: { ...payload.reasoning, effort: mappedEffort },
    };
  }

  const explicitEffort = configured.value.trim();
  if (explicitEffort === '') return payload;
  return {
    ...payload,
    reasoning: { ...payload.reasoning, effort: explicitEffort },
  };
};
