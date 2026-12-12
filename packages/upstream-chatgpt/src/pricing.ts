// Per-public-model pricing table for the ChatGPT subscription
// provider. ChatGPT bills as a flat-fee subscription rather than per-token,
// but Floway tracks usage cost as if the operator were paying OpenAI's public
// API rates. Values are USD per million tokens.
//
// Sources and refresh procedure:
// https://developers.openai.com/api/docs/pricing
// .agents/skills/fetching-models-pricing/

import { modelPricing, tokenPricingEntry, type ModelPricing } from '@floway-dev/protocols/common';

const GPT_5_4_PRICING = modelPricing(
  tokenPricingEntry({ input_tokens: '2.5', input_cache_read_tokens: '0.25', output_tokens: '15' }),
  tokenPricingEntry({ input_tokens: '1.25', input_cache_read_tokens: '0.13', output_tokens: '7.5' }, { serviceTier: 'flex' }),
  tokenPricingEntry({ input_tokens: '5', input_cache_read_tokens: '0.5', output_tokens: '30' }, { serviceTier: 'priority' }),
  // OpenAI's whole-request long-context rate. No flex/priority combination is
  // published, so those selector misses resolve to the whole Base vector.
  // https://web.archive.org/web/20260709205359/https://platform.openai.com/docs/pricing
  tokenPricingEntry({ input_tokens: '5', input_cache_read_tokens: '0.5', output_tokens: '22.5' }, { inputTokens: { operator: 'gt', value: 272000 } }),
);

// GPT Image 2 bills text input, image input, and image output as distinct token
// modalities. Cached input uses the published text-cache rate here; image
// responses currently report modality splits for input/output tokens but do
// not expose a modality split for cached tokens.
// https://developers.openai.com/api/docs/pricing#image-generation
export const GPT_IMAGE_2_PRICING = modelPricing(
  tokenPricingEntry({
    input_tokens: '5',
    input_cache_read_tokens: '1.25',
    input_image_tokens: '8',
    output_image_tokens: '30',
  }),
);

const CHATGPT_MODEL_PRICING: readonly (readonly [key: string | RegExp, pricing: ModelPricing])[] = [
  // GPT-6.3 Astra launched on 2026-12-11 in Codex and the API; ChatGPT's
  // `/codex/models` catalog was not probed before pricing it. OpenAI matches
  // GPT-6.2 Astra's Standard and Fast (`priority`) rates across both context
  // bands (repricing the whole request above 272k input tokens), and explicitly
  // omits both Flex and Ultrafast for this model, so those selectors fall back
  // to Base. Audio inputs bill at the Standard input / cached-input rates
  // (OpenAI counts 20 input tokens/sec inclusive of the 2x audio multiplier)
  // within the normal input token counters. Cache writes use the 30-minute
  // retention rate; the 12-hour write has no billing metric.
  // https://developers.openai.com/api/docs/models/gpt-6.3-astra
  // https://developers.openai.com/api/docs/pricing
  // https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/models-manager/models.json
  // https://github.com/anomalyco/models.dev/blob/b73d94632480f2819a9c61cf9e62751a1480e369/providers/openai/models/gpt-6.3-astra.toml
  ['gpt-6.3-astra', modelPricing(
    tokenPricingEntry({ input_tokens: '8', input_cache_read_tokens: '0.4', input_cache_write_tokens: '10', output_tokens: '40' }),
    tokenPricingEntry({ input_tokens: '16', input_cache_read_tokens: '0.8', input_cache_write_tokens: '20', output_tokens: '60' }, { inputTokens: { operator: 'gt', value: 272000 } }),
    tokenPricingEntry({ input_tokens: '16', input_cache_read_tokens: '0.8', input_cache_write_tokens: '20', output_tokens: '80' }, { serviceTier: 'priority' }),
    tokenPricingEntry({ input_tokens: '32', input_cache_read_tokens: '1.6', input_cache_write_tokens: '40', output_tokens: '120' }, { serviceTier: 'priority', inputTokens: { operator: 'gt', value: 272000 } }),
  )],
  // GPT-6.2 Astra and Sol launched on 2026-11-17 in Codex and the API; this
  // account's `/codex/models` catalog was not probed before they were priced.
  // OpenAI's cards fix every lane a Codex request can name: Standard, Fast
  // mode at 2x (recorded under `priority`, the id the Codex catalog selects
  // on), and Ultrafast, which Codex sends as `service_tier: "ultrafast"` and
  // which the Pro plans can use on these models. Each lane reprices the whole
  // request above 272k input tokens. Ultrafast is at its promotional 3x of
  // Standard through 2027-02-28 and becomes 6x on 2027-03-01 (Pacific time);
  // recheck both entries then. OpenAI publishes no Flex rate for either
  // model, so a `flex` selector resolves to Base. Cache writes use the
  // 30-minute retention rate; the 12-hour write has no billing metric.
  // https://developers.openai.com/api/docs/models/gpt-6.2-astra
  // https://developers.openai.com/api/docs/models/gpt-6.2-sol
  // https://developers.openai.com/api/docs/pricing
  // https://developers.openai.com/api/docs/guides/ultrafast-mode
  // https://learn.chatgpt.com/docs/whats-new/gpt-62-astra-sol
  // https://github.com/openai/codex/blob/c08843a5bd16de5524129b2f4270490447991984/codex-rs/core/src/session/model_catalog_settings.rs#L65-L70
  // https://github.com/anomalyco/models.dev/blob/2dbda9a2febeb5f62e116729ea0288ca75230129/providers/openai/models/gpt-6.2-astra.toml
  // https://github.com/anomalyco/models.dev/blob/2dbda9a2febeb5f62e116729ea0288ca75230129/providers/openai/models/gpt-6.2-sol.toml
  ['gpt-6.2-astra', modelPricing(
    tokenPricingEntry({ input_tokens: '8', input_cache_read_tokens: '0.4', input_cache_write_tokens: '10', output_tokens: '40' }),
    tokenPricingEntry({ input_tokens: '16', input_cache_read_tokens: '0.8', input_cache_write_tokens: '20', output_tokens: '60' }, { inputTokens: { operator: 'gt', value: 272000 } }),
    tokenPricingEntry({ input_tokens: '16', input_cache_read_tokens: '0.8', input_cache_write_tokens: '20', output_tokens: '80' }, { serviceTier: 'priority' }),
    tokenPricingEntry({ input_tokens: '32', input_cache_read_tokens: '1.6', input_cache_write_tokens: '40', output_tokens: '120' }, { serviceTier: 'priority', inputTokens: { operator: 'gt', value: 272000 } }),
    tokenPricingEntry({ input_tokens: '24', input_cache_read_tokens: '1.2', input_cache_write_tokens: '30', output_tokens: '120' }, { serviceTier: 'ultrafast' }),
    tokenPricingEntry({ input_tokens: '48', input_cache_read_tokens: '2.4', input_cache_write_tokens: '60', output_tokens: '180' }, { serviceTier: 'ultrafast', inputTokens: { operator: 'gt', value: 272000 } }),
  )],
  ['gpt-6.2-sol', modelPricing(
    tokenPricingEntry({ input_tokens: '2', input_cache_read_tokens: '0.1', input_cache_write_tokens: '2.5', output_tokens: '10' }),
    tokenPricingEntry({ input_tokens: '4', input_cache_read_tokens: '0.2', input_cache_write_tokens: '5', output_tokens: '15' }, { inputTokens: { operator: 'gt', value: 272000 } }),
    tokenPricingEntry({ input_tokens: '4', input_cache_read_tokens: '0.2', input_cache_write_tokens: '5', output_tokens: '20' }, { serviceTier: 'priority' }),
    tokenPricingEntry({ input_tokens: '8', input_cache_read_tokens: '0.4', input_cache_write_tokens: '10', output_tokens: '30' }, { serviceTier: 'priority', inputTokens: { operator: 'gt', value: 272000 } }),
    tokenPricingEntry({ input_tokens: '6', input_cache_read_tokens: '0.3', input_cache_write_tokens: '7.5', output_tokens: '30' }, { serviceTier: 'ultrafast' }),
    tokenPricingEntry({ input_tokens: '12', input_cache_read_tokens: '0.6', input_cache_write_tokens: '15', output_tokens: '45' }, { serviceTier: 'ultrafast', inputTokens: { operator: 'gt', value: 272000 } }),
  )],
  // Codex exposes this slug through its own model catalog. Its notional API
  // rate has a lower cached-input price than GPT-6 Sol, including in the
  // whole-request long-context band. Fast mode uses the `priority` wire tier.
  // https://developers.openai.com/api/docs/models/gpt-6.1-sol
  // https://github.com/openai/codex/blob/b1e72963c3b71a9265a551e54beff078384efed9/codex-rs/models-manager/models.json
  ['gpt-6.1-sol', modelPricing(
    tokenPricingEntry({ input_tokens: '2', input_cache_read_tokens: '0.1', input_cache_write_tokens: '2.5', output_tokens: '10' }),
    tokenPricingEntry({ input_tokens: '4', input_cache_read_tokens: '0.2', input_cache_write_tokens: '5', output_tokens: '15' }, { inputTokens: { operator: 'gt', value: 272000 } }),
    tokenPricingEntry({ input_tokens: '4', input_cache_read_tokens: '0.2', input_cache_write_tokens: '5', output_tokens: '20' }, { serviceTier: 'priority' }),
    tokenPricingEntry({ input_tokens: '8', input_cache_read_tokens: '0.4', input_cache_write_tokens: '10', output_tokens: '30' }, { serviceTier: 'priority', inputTokens: { operator: 'gt', value: 272000 } }),
    tokenPricingEntry({ input_tokens: '1', input_cache_read_tokens: '0.05', input_cache_write_tokens: '1.25', output_tokens: '5' }, { serviceTier: 'flex' }),
    tokenPricingEntry({ input_tokens: '2', input_cache_read_tokens: '0.1', input_cache_write_tokens: '2.5', output_tokens: '7.5' }, { serviceTier: 'flex', inputTokens: { operator: 'gt', value: 272000 } }),
  )],
  // GPT-6.1 Terra lists at half of GPT-6.1 Sol's rates across every lane. The
  // Codex catalog advertises a Fast lane for it, so the `priority` pair is
  // reachable; OpenAI publishes no Ultrafast column for this model, and the
  // catalog carries no service tier for it either.
  // https://developers.openai.com/api/docs/models/gpt-6.1-terra
  // https://developers.openai.com/api/docs/pricing
  // https://github.com/openai/codex/blob/rust-v0.166.0/codex-rs/models-manager/models.json
  // https://github.com/anomalyco/models.dev/blob/main/providers/openai/models/gpt-6.1-terra.toml
  ['gpt-6.1-terra', modelPricing(
    tokenPricingEntry({ input_tokens: '1', input_cache_read_tokens: '0.05', input_cache_write_tokens: '1.25', output_tokens: '5' }),
    tokenPricingEntry({ input_tokens: '2', input_cache_read_tokens: '0.1', input_cache_write_tokens: '2.5', output_tokens: '7.5' }, { inputTokens: { operator: 'gt', value: 272000 } }),
    tokenPricingEntry({ input_tokens: '2', input_cache_read_tokens: '0.1', input_cache_write_tokens: '2.5', output_tokens: '10' }, { serviceTier: 'priority' }),
    tokenPricingEntry({ input_tokens: '4', input_cache_read_tokens: '0.2', input_cache_write_tokens: '5', output_tokens: '15' }, { serviceTier: 'priority', inputTokens: { operator: 'gt', value: 272000 } }),
    tokenPricingEntry({ input_tokens: '0.5', input_cache_read_tokens: '0.025', input_cache_write_tokens: '0.625', output_tokens: '2.5' }, { serviceTier: 'flex' }),
    tokenPricingEntry({ input_tokens: '1', input_cache_read_tokens: '0.05', input_cache_write_tokens: '1.25', output_tokens: '3.75' }, { serviceTier: 'flex', inputTokens: { operator: 'gt', value: 272000 } }),
  )],
  // Daybreak Blue and Red are access programs rather than models of their own:
  // OpenAI bills the request against the underlying model, and tells callers to
  // select the program through `access_programs.cyber`. Their Codex slugs are
  // therefore priced as the models they resolve to — Blue as GPT-5.6 Sol, Red
  // as GPT-5.6 Cyber. Both catalogs agree, LiteLLM included.
  //
  // Neither slug advertises a service tier, so this table also omits the Fast
  // lane its underlying models sell elsewhere; a priority selector on either
  // id would name a lane Copilot-style catalogs never publish here.
  // https://developers.openai.com/api/docs/guides/daybreak
  // https://developers.openai.com/api/docs/pricing
  // https://github.com/openai/codex/blob/rust-v0.166.0/codex-rs/models-manager/models.json
  // https://github.com/anomalyco/models.dev/blob/main/providers/openai/models/gpt-daybreak-blue-latest.toml
  // https://github.com/BerriAI/litellm/blob/main/model_prices_and_context_window.json
  ['gpt-daybreak-blue-latest', modelPricing(
    tokenPricingEntry({ input_tokens: '4', input_cache_read_tokens: '0.4', input_cache_write_tokens: '5', output_tokens: '20' }),
    tokenPricingEntry({ input_tokens: '8', input_cache_read_tokens: '0.8', input_cache_write_tokens: '10', output_tokens: '30' }, { inputTokens: { operator: 'gt', value: 272000 } }),
  )],
  // GPT-5.6 Cyber publishes one band only: OpenAI's cyber table leaves the
  // long-context column empty, unlike the mainline cards that reprice above
  // 272k.
  // https://developers.openai.com/api/docs/models/gpt-5.6-cyber
  // https://developers.openai.com/api/docs/pricing
  // https://github.com/anomalyco/models.dev/blob/main/providers/openai/models/gpt-daybreak-red-latest.toml
  ['gpt-daybreak-red-latest', modelPricing(
    tokenPricingEntry({ input_tokens: '12.5', input_cache_read_tokens: '1.25', input_cache_write_tokens: '15.625', output_tokens: '75' }),
  )],
  // Announced on 2026-09-03 and rolling out first to enterprises in OpenAI's
  // Trusted Access Program; broader API and subscription access is coming in
  // the following days. The public model card already fixes the id, limits and
  // all six rate coordinates, so the notional table can price it before this
  // account's `/codex/models` catalog starts returning it. There is no
  // models.dev row to cross-check yet; OpenAI's Python SDK independently
  // recognizes the exact `gpt-6-astra` id.
  // https://developers.openai.com/api/docs/models/gpt-6-astra
  // https://openai.com/index/gpt-6-astra/
  // https://github.com/openai/openai-python/blob/3cc8d784ad05f75a265012ee86638adaf93d8bf2/src/openai/types/shared/chat_model.py
  ['gpt-6-astra', modelPricing(
    tokenPricingEntry({ input_tokens: '10', input_cache_read_tokens: '1', input_cache_write_tokens: '12.5', output_tokens: '50' }),
    tokenPricingEntry({ input_tokens: '20', input_cache_read_tokens: '2', input_cache_write_tokens: '25', output_tokens: '75' }, { inputTokens: { operator: 'gt', value: 272000 } }),
    tokenPricingEntry({ input_tokens: '20', input_cache_read_tokens: '2', input_cache_write_tokens: '25', output_tokens: '100' }, { serviceTier: 'priority' }),
    tokenPricingEntry({ input_tokens: '40', input_cache_read_tokens: '4', input_cache_write_tokens: '50', output_tokens: '150' }, { serviceTier: 'priority', inputTokens: { operator: 'gt', value: 272000 } }),
    tokenPricingEntry({ input_tokens: '5', input_cache_read_tokens: '0.5', input_cache_write_tokens: '6.25', output_tokens: '25' }, { serviceTier: 'flex' }),
    tokenPricingEntry({ input_tokens: '10', input_cache_read_tokens: '1', input_cache_write_tokens: '12.5', output_tokens: '37.5' }, { serviceTier: 'flex', inputTokens: { operator: 'gt', value: 272000 } }),
  )],
  // The remote Codex catalog gates GPT-6 Sol and Luna at client version
  // 0.155.0. OpenAI's public card supplies the complete Standard, Flex, and
  // Fast mode grid in both context bands; Codex reports Fast mode under the
  // legacy `priority` selector used by the billing path.
  // https://developers.openai.com/api/docs/pricing
  // https://github.com/openai/codex/blob/49e95cc73f4eb2999b1d14f863c009168df6122b/codex-rs/models-manager/models.json
  // https://github.com/anomalyco/models.dev/blob/67cb71f2b5ea59a6d076a70a509cdbe663e152c7/providers/openai/models/gpt-6-sol.toml
  // https://github.com/anomalyco/models.dev/blob/67cb71f2b5ea59a6d076a70a509cdbe663e152c7/providers/openai/models/gpt-6-luna.toml
  ['gpt-6-sol', modelPricing(
    tokenPricingEntry({ input_tokens: '2', input_cache_read_tokens: '0.2', input_cache_write_tokens: '2.5', output_tokens: '10' }),
    tokenPricingEntry({ input_tokens: '4', input_cache_read_tokens: '0.4', input_cache_write_tokens: '5', output_tokens: '15' }, { inputTokens: { operator: 'gt', value: 272000 } }),
    tokenPricingEntry({ input_tokens: '4', input_cache_read_tokens: '0.4', input_cache_write_tokens: '5', output_tokens: '20' }, { serviceTier: 'priority' }),
    tokenPricingEntry({ input_tokens: '8', input_cache_read_tokens: '0.8', input_cache_write_tokens: '10', output_tokens: '30' }, { serviceTier: 'priority', inputTokens: { operator: 'gt', value: 272000 } }),
    tokenPricingEntry({ input_tokens: '1', input_cache_read_tokens: '0.1', input_cache_write_tokens: '1.25', output_tokens: '5' }, { serviceTier: 'flex' }),
    tokenPricingEntry({ input_tokens: '2', input_cache_read_tokens: '0.2', input_cache_write_tokens: '2.5', output_tokens: '7.5' }, { serviceTier: 'flex', inputTokens: { operator: 'gt', value: 272000 } }),
  )],
  ['gpt-6-luna', modelPricing(
    tokenPricingEntry({ input_tokens: '0.1', input_cache_read_tokens: '0.01', input_cache_write_tokens: '0.125', output_tokens: '0.5' }),
    tokenPricingEntry({ input_tokens: '0.2', input_cache_read_tokens: '0.02', input_cache_write_tokens: '0.25', output_tokens: '0.75' }, { inputTokens: { operator: 'gt', value: 272000 } }),
    tokenPricingEntry({ input_tokens: '0.2', input_cache_read_tokens: '0.02', input_cache_write_tokens: '0.25', output_tokens: '1' }, { serviceTier: 'priority' }),
    tokenPricingEntry({ input_tokens: '0.4', input_cache_read_tokens: '0.04', input_cache_write_tokens: '0.5', output_tokens: '1.5' }, { serviceTier: 'priority', inputTokens: { operator: 'gt', value: 272000 } }),
    tokenPricingEntry({ input_tokens: '0.05', input_cache_read_tokens: '0.005', input_cache_write_tokens: '0.0625', output_tokens: '0.25' }, { serviceTier: 'flex' }),
    tokenPricingEntry({ input_tokens: '0.1', input_cache_read_tokens: '0.01', input_cache_write_tokens: '0.125', output_tokens: '0.375' }, { serviceTier: 'flex', inputTokens: { operator: 'gt', value: 272000 } }),
  )],
  // The GPT-5.6 family, refreshed from OpenAI's current card — the values
  // these replace were the launch rates, since cut across the board and by a
  // factor of five on Luna. OpenAI now publishes all four columns (standard,
  // flex, batch, fast mode) in both context bands, so the priority-long
  // combination that used to be deliberately absent is present here; flex
  // and batch quote the same numbers, and the entries carry the `flex`
  // coordinate because that is the one Codex can ask for. Priority is
  // recorded under its `priority` spelling even though OpenAI renamed the
  // lane to Fast mode on 2026-07-30, because `priority` is what responses
  // report back and therefore what billing selects on.
  // https://platform.openai.com/docs/pricing
  // https://github.com/sst/models.dev/blob/0b2318a699fb140b7e568228e05d3212c9f095dc/providers/openai/models/gpt-5.6-sol.toml
  // https://github.com/openai/codex/blob/d2d00b6632dc991aa4471db0529773029cae5d68/codex-rs/models-manager/models.json
  ['gpt-5.6-sol', modelPricing(
    tokenPricingEntry({ input_tokens: '4', input_cache_read_tokens: '0.4', input_cache_write_tokens: '5', output_tokens: '20' }),
    tokenPricingEntry({ input_tokens: '8', input_cache_read_tokens: '0.8', input_cache_write_tokens: '10', output_tokens: '30' }, { inputTokens: { operator: 'gt', value: 272000 } }),
    tokenPricingEntry({ input_tokens: '8', input_cache_read_tokens: '0.8', input_cache_write_tokens: '10', output_tokens: '40' }, { serviceTier: 'priority' }),
    tokenPricingEntry({ input_tokens: '16', input_cache_read_tokens: '1.6', input_cache_write_tokens: '20', output_tokens: '60' }, { serviceTier: 'priority', inputTokens: { operator: 'gt', value: 272000 } }),
    tokenPricingEntry({ input_tokens: '2', input_cache_read_tokens: '0.2', input_cache_write_tokens: '2.5', output_tokens: '10' }, { serviceTier: 'flex' }),
    tokenPricingEntry({ input_tokens: '4', input_cache_read_tokens: '0.4', input_cache_write_tokens: '5', output_tokens: '15' }, { serviceTier: 'flex', inputTokens: { operator: 'gt', value: 272000 } }),
  )],
  ['gpt-5.6-terra', modelPricing(
    tokenPricingEntry({ input_tokens: '2', input_cache_read_tokens: '0.2', input_cache_write_tokens: '2.5', output_tokens: '12' }),
    tokenPricingEntry({ input_tokens: '4', input_cache_read_tokens: '0.4', input_cache_write_tokens: '5', output_tokens: '18' }, { inputTokens: { operator: 'gt', value: 272000 } }),
    tokenPricingEntry({ input_tokens: '4', input_cache_read_tokens: '0.4', input_cache_write_tokens: '5', output_tokens: '24' }, { serviceTier: 'priority' }),
    tokenPricingEntry({ input_tokens: '8', input_cache_read_tokens: '0.8', input_cache_write_tokens: '10', output_tokens: '36' }, { serviceTier: 'priority', inputTokens: { operator: 'gt', value: 272000 } }),
    tokenPricingEntry({ input_tokens: '1', input_cache_read_tokens: '0.1', input_cache_write_tokens: '1.25', output_tokens: '6' }, { serviceTier: 'flex' }),
    tokenPricingEntry({ input_tokens: '2', input_cache_read_tokens: '0.2', input_cache_write_tokens: '2.5', output_tokens: '9' }, { serviceTier: 'flex', inputTokens: { operator: 'gt', value: 272000 } }),
  )],
  ['gpt-5.6-luna', modelPricing(
    tokenPricingEntry({ input_tokens: '0.2', input_cache_read_tokens: '0.02', input_cache_write_tokens: '0.25', output_tokens: '1.2' }),
    tokenPricingEntry({ input_tokens: '0.4', input_cache_read_tokens: '0.04', input_cache_write_tokens: '0.5', output_tokens: '1.8' }, { inputTokens: { operator: 'gt', value: 272000 } }),
    tokenPricingEntry({ input_tokens: '0.4', input_cache_read_tokens: '0.04', input_cache_write_tokens: '0.5', output_tokens: '2.4' }, { serviceTier: 'priority' }),
    tokenPricingEntry({ input_tokens: '0.8', input_cache_read_tokens: '0.08', input_cache_write_tokens: '1', output_tokens: '3.6' }, { serviceTier: 'priority', inputTokens: { operator: 'gt', value: 272000 } }),
    tokenPricingEntry({ input_tokens: '0.1', input_cache_read_tokens: '0.01', input_cache_write_tokens: '0.125', output_tokens: '0.6' }, { serviceTier: 'flex' }),
    tokenPricingEntry({ input_tokens: '0.2', input_cache_read_tokens: '0.02', input_cache_write_tokens: '0.25', output_tokens: '0.9' }, { serviceTier: 'flex', inputTokens: { operator: 'gt', value: 272000 } }),
  )],
  // Codex's own model, absent from this table until now. OpenAI lists it in
  // the specialized-models card with a Fast mode column at double the
  // standard rates and no long-context band.
  // https://platform.openai.com/docs/pricing
  ['gpt-5.3-codex', modelPricing(
    tokenPricingEntry({ input_tokens: '1.75', input_cache_read_tokens: '0.175', output_tokens: '14' }),
    tokenPricingEntry({ input_tokens: '3.5', input_cache_read_tokens: '0.35', output_tokens: '28' }, { serviceTier: 'priority' }),
  )],
  ['gpt-5.5', modelPricing(
    tokenPricingEntry({ input_tokens: '5', input_cache_read_tokens: '0.5', output_tokens: '30' }),
    tokenPricingEntry({ input_tokens: '2.5', input_cache_read_tokens: '0.25', output_tokens: '15' }, { serviceTier: 'flex' }),
    tokenPricingEntry({ input_tokens: '12.5', input_cache_read_tokens: '1.25', output_tokens: '75' }, { serviceTier: 'priority' }),
  )],
  ['gpt-5.4', GPT_5_4_PRICING],
  ['gpt-5.4-mini', modelPricing(
    tokenPricingEntry({ input_tokens: '0.75', input_cache_read_tokens: '0.075', output_tokens: '4.5' }),
    tokenPricingEntry({ input_tokens: '0.375', input_cache_read_tokens: '0.0375', output_tokens: '2.25' }, { serviceTier: 'flex' }),
    tokenPricingEntry({ input_tokens: '1.5', input_cache_read_tokens: '0.15', output_tokens: '9' }, { serviceTier: 'priority' }),
  )],
  // No public price surface; notional clone of gpt-5.4.
  ['codex-auto-review', GPT_5_4_PRICING],
];

export const pricingForChatGPTPublicModelId = (modelId: string): ModelPricing | null => {
  for (const [key, pricing] of CHATGPT_MODEL_PRICING) {
    if (typeof key === 'string' ? modelId === key : key.test(modelId)) return pricing;
  }
  return null;
};
