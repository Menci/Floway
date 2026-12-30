import { ensureChatGPTAccessToken, mintChatGPTAccessToken } from './access-token.ts';
import { ChatGPTOAuthSessionTerminatedError } from './auth/oauth.ts';
import { assertChatGPTUpstreamRecord } from './config.ts';
import {
  CHATGPT_BACKEND_BASE,
  CHATGPT_CLI_VERSION,
  CHATGPT_IMAGE_MODEL_ID,
  CHATGPT_MODELS_PATH,
  CHATGPT_ORIGINATOR,
  CHATGPT_USER_AGENT,
} from './constants.ts';
import { CHATGPT_DEFAULT_OPTIONS } from './defaults.ts';
import { GPT_IMAGE_2_PRICING, pricingForChatGPTPublicModelId } from './pricing.ts';
import {
  assertChatGPTUpstreamState,
  persistChatGPTRefreshTokenRotation,
  persistChatGPTTerminalState,
} from './state.ts';
import type { Fetcher } from '@floway-dev/http';
import {
  resolveEffectiveOptions,
  UpstreamModelsUnavailableError,
  type GenerationModelInfo,
  type UpstreamGetModelsOptions,
  type UpstreamModel,
  type UpstreamOptionValues,
  type UpstreamRecord,
} from '@floway-dev/upstream';

interface ChatGPTUpstreamData {
  useResponsesLite: boolean;
  supportsDisabledReasoning?: boolean;
}

export interface ChatGPTRawModel {
  id: string;
  display_name: string;
  // The default and config-override ceiling are separate upstream fields.
  // https://github.com/openai/codex/blob/15fd656ddb55bd82a208fb9f00681880523f5260/codex-rs/models-manager/src/model_info.rs#L19-L31
  context_window: number;
  max_context_window?: number;
  // Preserve upstream additions independently of Floway's supported inputs.
  // https://github.com/openai/codex/blob/rust-v0.169.0/codex-rs/protocol/src/openai_models.rs#L178-L185
  input_modalities?: readonly string[];
  reasoning_efforts?: readonly string[];
  default_reasoning_effort?: string;
  // Codex selects the wire representation from catalog metadata, not the slug.
  // https://github.com/openai/codex/blob/3d2ee51ca2d5db578f328aa75e20aa22c0197c9a/codex-rs/protocol/src/openai_models.rs#L458-L463
  use_responses_lite?: boolean;
  image_detail_original?: boolean;
}

// `fetcher` is required so the catalog refresh traverses the same proxy/
// dial chain configured for request-time traffic. A null account id omits the
// header entirely — the upstream reads an absent header as "whichever account
// this bearer belongs to", where an empty one is a malformed value.
export const fetchChatGPTCatalog = async (opts: { accessToken: string; accountId: string | null; signal?: AbortSignal | undefined; fetcher: Fetcher }): Promise<ChatGPTRawModel[]> => {
  const response = await opts.fetcher(`${CHATGPT_BACKEND_BASE}${CHATGPT_MODELS_PATH}?client_version=${CHATGPT_CLI_VERSION}`, {
    method: 'GET',
    headers: {
      authorization: `Bearer ${opts.accessToken}`,
      ...(opts.accountId === null ? {} : { 'chatgpt-account-id': opts.accountId }),
      originator: CHATGPT_ORIGINATOR,
      'user-agent': CHATGPT_USER_AGENT,
      version: CHATGPT_CLI_VERSION,
      accept: 'application/json',
    },
    signal: opts.signal,
  });
  if (!response.ok) {
    throw new UpstreamModelsUnavailableError({ status: response.status, headers: new Headers(response.headers), body: await response.text() });
  }
  const parsed = await response.json() as { models?: unknown };
  if (!Array.isArray(parsed.models)) throw new Error('ChatGPT /models response missing models array');
  return parsed.models.map(assertRawModel);
};

const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const assertContextWindow = (value: unknown, id: string, field: string): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`ChatGPT model entry ${id} ${field} must be a positive safe integer`);
  }
  return value;
};

// Optional capabilities follow the upstream schema; malformed values expose
// contract drift instead of silently changing the advertised model behavior.
const assertRawModel = (value: unknown): ChatGPTRawModel => {
  if (!isPlainRecord(value)) throw new TypeError('ChatGPT model entry is not an object');
  const slug = value.slug;
  if (typeof slug !== 'string') throw new TypeError('ChatGPT model entry missing slug');
  const display_name = value.display_name;
  if (typeof display_name !== 'string') throw new TypeError(`ChatGPT model entry ${slug} missing display_name`);
  const context_window = assertContextWindow(value.context_window, slug, 'context_window');

  const raw: ChatGPTRawModel = { id: slug, display_name, context_window };
  if (value.max_context_window !== undefined && value.max_context_window !== null) {
    raw.max_context_window = assertContextWindow(value.max_context_window, slug, 'max_context_window');
  }

  if (value.input_modalities !== undefined) {
    if (!Array.isArray(value.input_modalities)) throw new TypeError(`ChatGPT model entry ${slug} input_modalities not an array`);
    const out: string[] = [];
    for (const m of value.input_modalities) {
      if (typeof m !== 'string' || m.length === 0) throw new TypeError(`ChatGPT model entry ${slug} input_modalities entry must be a non-empty string`);
      if (!out.includes(m)) out.push(m);
    }
    raw.input_modalities = out;
  }

  if (value.supported_reasoning_levels !== undefined) {
    if (!Array.isArray(value.supported_reasoning_levels)) throw new TypeError(`ChatGPT model entry ${slug} supported_reasoning_levels not an array`);
    const efforts: string[] = [];
    for (const entry of value.supported_reasoning_levels) {
      if (!isPlainRecord(entry) || typeof entry.effort !== 'string' || entry.effort.length === 0) {
        throw new TypeError(`ChatGPT model entry ${slug} reasoning level entry malformed`);
      }
      if (!efforts.includes(entry.effort)) efforts.push(entry.effort);
    }
    raw.reasoning_efforts = efforts;
  }

  if (value.supports_image_detail_original !== undefined) {
    if (typeof value.supports_image_detail_original !== 'boolean') {
      throw new TypeError(`ChatGPT model entry ${slug} supports_image_detail_original not a boolean`);
    }
    raw.image_detail_original = value.supports_image_detail_original;
  }

  if (value.default_reasoning_level !== undefined) {
    if (typeof value.default_reasoning_level !== 'string' || value.default_reasoning_level.length === 0) {
      throw new TypeError(`ChatGPT model entry ${slug} default_reasoning_level malformed`);
    }
    raw.default_reasoning_effort = value.default_reasoning_level;
  }

  if (value.use_responses_lite !== undefined) {
    if (typeof value.use_responses_lite !== 'boolean') {
      throw new TypeError(`ChatGPT model entry ${slug} use_responses_lite not a boolean`);
    }
    raw.use_responses_lite = value.use_responses_lite;
  }

  return raw;
};

export const chatgptModelUsesResponsesLite = (model: UpstreamModel): boolean => {
  const upstreamData = model.upstreamData;
  if (upstreamData === undefined) return false;
  if (!isPlainRecord(upstreamData)) {
    throw new TypeError(`ChatGPT model ${model.id} upstreamData is not an object`);
  }
  const value = upstreamData.useResponsesLite;
  if (value === undefined) return false;
  if (typeof value !== 'boolean') {
    throw new TypeError(`ChatGPT model ${model.id} upstreamData.useResponsesLite is not a boolean`);
  }
  return value;
};

// Every entry returned by the remote ChatGPT catalog is an OpenAI Responses chat model.
// Pricing is looked up from the per-slug table in pricing.ts so the dashboard
// can report a notional API-rate price even though ChatGPT bills as a
// flat-fee subscription. Provider-owned models such as gpt-image-2 are added
// separately and never pass through this mapper.
//
// `options` is the upstream-resolved option set (provider defaults merged with
// the row's `optionOverrides`); it propagates per-model so downstream pipeline
// stages can read the effective set without re-resolving.
export const chatgptRawToUpstreamModel = (raw: ChatGPTRawModel, options: UpstreamOptionValues): UpstreamModel => {
  const contextWindow = assertContextWindow(raw.context_window, raw.id, 'context_window');
  const maxContextWindow = raw.max_context_window === undefined
    ? undefined
    : assertContextWindow(raw.max_context_window, raw.id, 'max_context_window');
  if (maxContextWindow !== undefined && contextWindow > maxContextWindow) {
    throw new RangeError(`ChatGPT model ${raw.id} context_window exceeds max_context_window`);
  }
  if (raw.use_responses_lite !== undefined && typeof raw.use_responses_lite !== 'boolean') {
    throw new TypeError(`ChatGPT model entry ${raw.id} use_responses_lite not a boolean`);
  }
  const pricing = pricingForChatGPTPublicModelId(raw.id);
  const generation: GenerationModelInfo = {};
  const input = raw.input_modalities?.filter(modality => modality === 'text' || modality === 'image' || modality === 'audio');
  if (input !== undefined) {
    generation.modalities = { input, output: ['text'] };
  }
  // Upstream `ModelInfo` declares `supports_image_detail_original` under
  // `#[serde(default)]`, so an omitted field means unsupported (`false`) and is
  // always recorded as an explicit boolean.
  // https://github.com/openai/codex/blob/f66d793a2d78287c8c28a5f41f39c58ac49bcc25/codex-rs/protocol/src/openai_models.rs#L383-L385
  generation.image_detail_original = raw.image_detail_original ?? false;
  const efforts = raw.reasoning_efforts ?? [];
  const requestedDefault = raw.default_reasoning_effort;
  if (efforts.length > 0 && requestedDefault !== undefined && !efforts.includes(requestedDefault)) {
    throw new Error(`ChatGPT model ${raw.id}: default_reasoning_level not in supported_reasoning_levels`);
  }
  // Codex resolves Ultra and Persistent locally, and Floway declares disabling
  // support via `can_disable` on the reasoning block.
  // https://github.com/openai/codex/blob/rust-v0.177.0/codex-rs/protocol/src/openai_models/reasoning_effort.rs#L9-L39
  const canDisable = efforts.includes('none');
  const hasClientOnlyPreset = efforts.includes('ultra') || efforts.includes('persistent');
  const supported = efforts.filter(effort => effort !== 'ultra' && effort !== 'persistent' && effort !== 'none');
  if (supported.length > 0) {
    const effortDefault = requestedDefault !== undefined && supported.includes(requestedDefault)
      ? requestedDefault
      : supported.includes('medium') ? 'medium' : supported[0]!;
    generation.reasoning = {
      effort: { supported, default: effortDefault },
      ...(canDisable ? { can_disable: true } : {}),
    };
  }
  return {
    id: raw.id,
    upstreamModelId: raw.id,
    display_name: raw.display_name,
    owned_by: 'openai',
    kind: 'generation',
    limits: {
      max_context_window_tokens: maxContextWindow ?? contextWindow,
    },
    endpoints: { openaiResponses: {} },
    upstreamData: {
      useResponsesLite: raw.use_responses_lite ?? false,
      // Persistent resolves to "disabled". An Ultra-only or none-only list
      // explicitly declares no wire efforts, unlike a missing list.
      // https://github.com/openai/codex/blob/rust-v0.177.0/codex-rs/protocol/src/openai_models/reasoning_effort.rs#L36-L37
      ...(hasClientOnlyPreset || (canDisable && supported.length === 0) ? { supportsDisabledReasoning: efforts.includes('persistent') } : {}),
    } satisfies ChatGPTUpstreamData,
    options,
    opaqueBlobCompatibilityScope: { bindToUpstream: true, key: 'openai' },
    ...(pricing ? { pricing } : {}),
    ...(Object.keys(generation).length > 0 ? { generation } : {}),
  };
};

// CLIProxyAPI exposes Codex's built-in image models for every plan, then
// rejects image dispatch only when the JWT plan is explicitly `free`; missing
// and future plan values fail open. Mirror that account-eligibility rule here
// while keeping the image model outside the remote chat-model catalog.
// https://github.com/router-for-me/CLIProxyAPI/blob/2e6b1d83f6c304a102aa33c1faf0a4f94d0d331e/internal/runtime/executor/codex_executor_request.go#L381-L449
// https://github.com/router-for-me/CLIProxyAPI/blob/2e6b1d83f6c304a102aa33c1faf0a4f94d0d331e/sdk/cliproxy/auth/conductor_execution.go#L1036-L1066
export const chatgptPlanSupportsImages = (planType: string | undefined): boolean =>
  planType?.trim().toLowerCase() !== 'free';

export const chatgptImageUpstreamModel = (options: UpstreamOptionValues): UpstreamModel => ({
  id: CHATGPT_IMAGE_MODEL_ID,
  upstreamModelId: CHATGPT_IMAGE_MODEL_ID,
  display_name: 'GPT-Image-2',
  owned_by: 'openai',
  kind: 'generation',
  limits: {},
  generation: { modalities: { input: ['text', 'image'], output: ['image'] } },
  endpoints: { openaiImagesGenerations: {}, openaiImagesEdits: {} },
  options,
  opaqueBlobCompatibilityScope: { bindToUpstream: true, key: 'openai' },
  pricing: GPT_IMAGE_2_PRICING,
});

export const getChatGPTModels = async (
  record: UpstreamRecord,
  options: UpstreamGetModelsOptions,
): Promise<readonly UpstreamModel[]> => {
  assertChatGPTUpstreamRecord(record);
  assertChatGPTUpstreamState(record.state);
  const accountIdentity = record.config.accounts[0];
  const resolvedOptions = resolveEffectiveOptions(CHATGPT_DEFAULT_OPTIONS, [record.optionOverrides]);
  // Lite accepts client-executed tool schemas. Default hosted search to Floway's
  // shim while keeping an explicit upstream search mode authoritative.
  // https://github.com/openai/codex/blob/rust-v0.178.0/codex-rs/core/src/tools/spec_plan.rs#L931-L941
  const liteOptions = resolveEffectiveOptions(CHATGPT_DEFAULT_OPTIONS, [
    { openaiResponsesWebSearch: 'shim' },
    record.optionOverrides,
  ]);
  const { fetcher, repo } = options;

  // A model-list refresh is the first thing a brand-new ChatGPT upstream does,
  // and it is the only place outside the data plane that mints an access token.
  // If the refresh_token has been revoked upstream, flip the row to
  // `refresh_failed` so the dashboard stops claiming the credential is active,
  // then rethrow so the caller's models-cache records the failure.
  let access;
  try {
    access = await ensureChatGPTAccessToken(
      repo.upstreams,
      record.id,
      accountIdentity.chatgptAccountId,
      (refreshToken, signal) => mintChatGPTAccessToken(
        refreshToken,
        fetcher,
        newRefreshToken => persistChatGPTRefreshTokenRotation(
          repo.upstreams,
          record.id,
          accountIdentity.chatgptAccountId,
          newRefreshToken,
          { onMissing: 'throw' },
        ),
        signal,
      ),
    );
  } catch (err) {
    if (err instanceof ChatGPTOAuthSessionTerminatedError) {
      await persistChatGPTTerminalState(
        repo.upstreams,
        record.id,
        accountIdentity.chatgptAccountId,
        'refresh_failed',
        err.upstreamMessage,
        { onMissing: 'throw' },
      );
    }
    throw err;
  }

  const raw = await fetchChatGPTCatalog({
    accessToken: access.token,
    accountId: accountIdentity.chatgptAccountId,
    fetcher,
  });
  // Surface every model the upstream returns, including ones whose ChatGPT-side
  // `visibility` is `hide` (e.g. codex-auto-review). Operators can still
  // dispatch to them through Floway and toggle them per-upstream as needed.
  const models = raw.map(r => chatgptRawToUpstreamModel(r, r.use_responses_lite ? liteOptions : resolvedOptions));
  if (chatgptPlanSupportsImages(access.planType ?? accountIdentity.planType ?? undefined)) {
    models.push(chatgptImageUpstreamModel(resolvedOptions));
  }
  return models;
};
