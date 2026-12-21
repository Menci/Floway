// Per-public-model pricing for the Claude Code (Claude.ai subscription)
// provider. Values are notional USD per million tokens at Anthropic's public
// API rates, so an operator can compare subscription value with direct spend.
// https://github.com/anomalyco/models.dev/blob/8e6d393c01cb42d41a92f18725eef545e7190efb/packages/core/src/schema.ts
// https://docs.claude.com/en/docs/about-claude/pricing
//
// Prompt-cache writes are input × 1.25 (5-minute) and × 2 (1-hour). Reads are
// normally × 0.1, with model-specific reductions to × 0.05 on Opus 5.5/5.6 and
// Sonnet 5.5/5.6, and × 0.025 on Fable 5.1/5.2 and Mythos 5.1/5.2. Fast mode
// is an explicit `serviceTier: 'fast'` entry whose cache rates are recorded
// with the same multiplier as token I/O.
//
// Refresh procedure: .agents/skills/fetching-models-pricing/.

import {
  modelPricing,
  type ModelPricing,
  type PriceVector,
  tokenBasePricing,
  tokenPricingEntry,
} from '@floway-dev/pricing';

const fastPricing = (rates: PriceVector, fastRates: PriceVector): ModelPricing =>
  modelPricing(tokenPricingEntry(rates), tokenPricingEntry(fastRates, { serviceTier: 'fast' }));

const OPUS_RATES = { input_tokens: '5', input_cache_read_tokens: '0.5', input_cache_write_tokens: '6.25', input_cache_write_1h_tokens: '10', output_tokens: '25' };
const SONNET_PRICING = tokenBasePricing({ input_tokens: '3', input_cache_read_tokens: '0.3', input_cache_write_tokens: '3.75', input_cache_write_1h_tokens: '6', output_tokens: '15' });
// Sonnet 5.6 retains Sonnet 5.5's $2/$10 base rates and 0.05x cache-read
// multiplier, with no Fast mode on any platform.
// https://platform.claude.com/docs/en/models/sonnet-5-6/overview
const SONNET_5_6_PRICING = tokenBasePricing({ input_tokens: '2', input_cache_read_tokens: '0.1', input_cache_write_tokens: '2.5', input_cache_write_1h_tokens: '4', output_tokens: '10' });
// Sonnet 5.5 cuts cache reads to 0.05x while retaining Sonnet 5's remaining
// rates. Keep the two cards separate so a change to either model cannot
// silently alter the other.
// https://platform.claude.com/docs/en/models/sonnet-5-5/overview
const SONNET_5_5_PRICING = tokenBasePricing({ input_tokens: '2', input_cache_read_tokens: '0.1', input_cache_write_tokens: '2.5', input_cache_write_1h_tokens: '4', output_tokens: '10' });
// https://platform.claude.com/docs/en/models/sonnet-5/overview
const SONNET_5_PRICING = tokenBasePricing({ input_tokens: '2', input_cache_read_tokens: '0.2', input_cache_write_tokens: '2.5', input_cache_write_1h_tokens: '4', output_tokens: '10' });
const OPUS_PRICING = tokenBasePricing(OPUS_RATES);
const OPUS_FAST6X_PRICING = fastPricing(OPUS_RATES, { input_tokens: '30', input_cache_read_tokens: '3', input_cache_write_tokens: '37.5', input_cache_write_1h_tokens: '60', output_tokens: '150' });
const OPUS_FAST2X_PRICING = fastPricing(OPUS_RATES, { input_tokens: '10', input_cache_read_tokens: '1', input_cache_write_tokens: '12.5', input_cache_write_1h_tokens: '20', output_tokens: '50' });
// Opus 5.6 keeps Opus 5.5's $4/$20 base rates and 0.05x cache-read multiplier,
// but Fast mode is unavailable on the first-party Claude API and Claude
// subscriptions (Google Cloud only), so this card stays Base-only.
// https://platform.claude.com/docs/en/models/opus-5-6/overview
// https://platform.claude.com/docs/en/build-with-claude/fast-mode#feature-availability
// https://code.claude.com/docs/en/fast-mode
const OPUS_5_6_PRICING = tokenBasePricing({ input_tokens: '4', input_cache_read_tokens: '0.2', input_cache_write_tokens: '5', input_cache_write_1h_tokens: '8', output_tokens: '20' });
const OPUS_5_5_PRICING = fastPricing(
  { input_tokens: '4', input_cache_read_tokens: '0.2', input_cache_write_tokens: '5', input_cache_write_1h_tokens: '8', output_tokens: '20' },
  { input_tokens: '8', input_cache_read_tokens: '0.4', input_cache_write_tokens: '10', input_cache_write_1h_tokens: '16', output_tokens: '40' },
);
const HAIKU_5_5_PRICING = modelPricing(
  tokenPricingEntry({ input_tokens: '0.1', input_cache_read_tokens: '0.01', input_cache_write_tokens: '0.125', input_cache_write_1h_tokens: '0.2', output_tokens: '0.5' }),
  tokenPricingEntry(
    { input_tokens: '0.5', input_cache_read_tokens: '0.05', input_cache_write_tokens: '0.625', input_cache_write_1h_tokens: '1', output_tokens: '2.5' },
    { inputTokens: { operator: 'gt', value: 100000 } },
  ),
);
const FABLE_5_2_PRICING = fastPricing(
  { input_tokens: '8', input_cache_read_tokens: '0.2', input_cache_write_tokens: '10', input_cache_write_1h_tokens: '16', output_tokens: '40' },
  { input_tokens: '16', input_cache_read_tokens: '0.4', input_cache_write_tokens: '20', input_cache_write_1h_tokens: '32', output_tokens: '80' },
);
const FABLE_5_1_PRICING = tokenBasePricing({ input_tokens: '10', input_cache_read_tokens: '0.25', input_cache_write_tokens: '12.5', input_cache_write_1h_tokens: '20', output_tokens: '50' });

const CLAUDE_CODE_MODEL_PRICING: Record<string, ModelPricing> = {
  // https://platform.claude.com/docs/en/models/opus-5-6/overview
  // https://platform.claude.com/docs/en/about-claude/pricing
  // https://github.com/anomalyco/models.dev/blob/d4b479899b1bfde691cea9a4e0fd2fc66556a85f/providers/anthropic/models/claude-opus-5-6.toml
  'claude-opus-5-6': OPUS_5_6_PRICING,
  // https://platform.claude.com/docs/en/models/opus-5-5/overview
  // https://platform.claude.com/docs/en/about-claude/pricing
  // https://github.com/anomalyco/models.dev/blob/1ba7a9dff9a2be54e824d7211475b8d9d3b4c5de/providers/anthropic/models/claude-opus-5-5.toml
  'claude-opus-5-5': OPUS_5_5_PRICING,
  'claude-opus-5': OPUS_FAST2X_PRICING,
  'claude-opus-4-8': OPUS_FAST2X_PRICING,
  'claude-opus-4-7': OPUS_FAST6X_PRICING,
  'claude-opus-4-6': OPUS_FAST6X_PRICING,
  // Claude Code accepts the same id returned by Anthropic's model catalog.
  // https://support.claude.com/en/articles/11940350-claude-code-model-configuration
  // https://platform.claude.com/docs/en/models/sonnet-5-6/overview
  // https://platform.claude.com/docs/en/about-claude/pricing
  // https://github.com/anomalyco/models.dev/blob/823c1309e6884685f36acbb410d640e1a666b5c7/providers/anthropic/models/claude-sonnet-5-6.toml
  'claude-sonnet-5-6': SONNET_5_6_PRICING,
  'claude-sonnet-5-5': SONNET_5_5_PRICING,
  'claude-sonnet-5': SONNET_5_PRICING,
  'claude-sonnet-4-6': SONNET_PRICING,
  // Haiku 5.5 prices the whole request at its long-context rate when the
  // prompt exceeds 100,000 input tokens.
  // https://platform.claude.com/docs/en/models/haiku-5-5/overview
  // https://github.com/anomalyco/models.dev/blob/bde18f10ee3da7d5eb4cc07bfd3d374a93a8f025/providers/anthropic/models/claude-haiku-5-5.toml
  'claude-haiku-5-5': HAIKU_5_5_PRICING,
  // Fable 5.2 drops base I/O to $8/$40 while keeping the 0.025× cache-read
  // multiplier and adds a 2× Fast mode lane whose prompt-caching multipliers
  // stack on top of Fast mode rates.
  // https://platform.claude.com/docs/en/models/fable-5-2/overview
  // https://platform.claude.com/docs/en/about-claude/pricing
  // https://platform.claude.com/docs/en/build-with-claude/fast-mode
  // https://github.com/anomalyco/models.dev/blob/a12a641a9ac6d05316962d69b8e034e93af7e650/providers/anthropic/models/claude-fable-5-2.toml
  'claude-fable-5-2': FABLE_5_2_PRICING,
  // Fable 5.1 keeps Fable 5's base rates while cutting cache reads to 0.025×.
  // https://platform.claude.com/docs/en/models/fable-5-1/overview
  // https://platform.claude.com/docs/en/about-claude/pricing
  // https://github.com/anomalyco/models.dev/blob/bf06cd2a3ae2922acd435ddc441ca5874f93ee8a/providers/anthropic/models/claude-fable-5-1.toml
  'claude-fable-5-1': FABLE_5_1_PRICING,
  'claude-fable-5': tokenBasePricing({ input_tokens: '10', input_cache_read_tokens: '1', input_cache_write_tokens: '12.5', input_cache_write_1h_tokens: '20', output_tokens: '50' }),
  // Mythos is Anthropic's gated cyber-defence family; the subscription catalog
  // lists it only for organizations verified through the Trusted Access
  // program, but the public card fixes its rates. Each release matches its
  // sibling Fable card (5.2 at $8/$40 with 0.025× cache reads and 2× Fast
  // mode, 5.1 at $10/$50 with 0.025× cache reads, and 5 at $10/$50 with the
  // standard 0.1× read multiplier).
  // https://platform.claude.com/docs/en/models/mythos-5-2/overview
  // https://platform.claude.com/docs/en/models/mythos-5-1/overview
  // https://platform.claude.com/docs/en/models/mythos-5/overview
  // https://platform.claude.com/docs/en/about-claude/pricing
  'claude-mythos-5-2': FABLE_5_2_PRICING,
  'claude-mythos-5-1': FABLE_5_1_PRICING,
  'claude-mythos-5': tokenBasePricing({ input_tokens: '10', input_cache_read_tokens: '1', input_cache_write_tokens: '12.5', input_cache_write_1h_tokens: '20', output_tokens: '50' }),
  'claude-sonnet-4-5': SONNET_PRICING,
  'claude-opus-4-5': OPUS_PRICING,
  'claude-haiku-4-5': tokenBasePricing({ input_tokens: '1', input_cache_read_tokens: '0.1', input_cache_write_tokens: '1.25', input_cache_write_1h_tokens: '2', output_tokens: '5' }),
  'claude-opus-4-1': tokenBasePricing({ input_tokens: '15', input_cache_read_tokens: '1.5', input_cache_write_tokens: '18.75', input_cache_write_1h_tokens: '30', output_tokens: '75' }),
};

export const pricingForClaudeCodePublicModelId = (modelId: string): ModelPricing | null =>
  CLAUDE_CODE_MODEL_PRICING[modelId] ?? null;
