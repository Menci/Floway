// Per-public-model pricing table used by the Copilot provider. Keys target
// the public model id that survives Claude variant merging (e.g.
// `claude-opus-4-7`, `gpt-5.4`). Every entry carries explicit
// USD-per-million-token rates for its selector coordinate.
//
// Source of truth for Copilot pricing updates:
// https://docs.github.com/en/copilot/reference/copilot-billing/models-and-pricing
// After changing this table, run the unit-price backfill for existing rows.
// Refresh procedure: .agents/skills/fetching-models-pricing/.
import { modelPricing, type ModelPricing, tokenBasePricing, tokenPricingEntry } from '@floway-dev/pricing';

type PricingRule = readonly [key: string | RegExp, pricing: ModelPricing];

const COPILOT_MODEL_PRICING: readonly PricingRule[] = [
  ['claude-opus-4-5', tokenBasePricing({ input_tokens: '5', input_cache_read_tokens: '0.5', input_cache_write_tokens: '6.25', output_tokens: '25' })],
  // Anthropic public Fast Mode pricing is 6× base for Opus 4.6 / 4.7.
  // https://docs.claude.com/en/build-with-claude/fast-mode
  [/^claude-opus-4-[67]$/, modelPricing(
    tokenPricingEntry({ input_tokens: '5', input_cache_read_tokens: '0.5', input_cache_write_tokens: '6.25', output_tokens: '25' }),
    tokenPricingEntry({ input_tokens: '30', input_cache_read_tokens: '3', input_cache_write_tokens: '37.5', output_tokens: '150' }, { serviceTier: 'fast' }),
  )],
  ['claude-opus-4-8', modelPricing(
    tokenPricingEntry({ input_tokens: '5', input_cache_read_tokens: '0.5', input_cache_write_tokens: '6.25', output_tokens: '25' }),
    tokenPricingEntry({ input_tokens: '10', input_cache_read_tokens: '1', input_cache_write_tokens: '12.5', output_tokens: '50' }, { serviceTier: 'fast' }),
  )],
  // Opus 5 lists at Opus 4.8 rates; Copilot bills it at provider API list price.
  // https://github.blog/changelog/2026-07-24-claude-opus-5-is-now-available-in-github-copilot/
  ['claude-opus-5', modelPricing(
    tokenPricingEntry({ input_tokens: '5', input_cache_read_tokens: '0.5', input_cache_write_tokens: '6.25', output_tokens: '25' }),
    tokenPricingEntry({ input_tokens: '10', input_cache_read_tokens: '1', input_cache_write_tokens: '12.5', output_tokens: '50' }, { serviceTier: 'fast' }),
  )],
  // Copilot's public billing card exposes only the base Opus 5.5 lane. The
  // Claude API offers Fast mode, but the Copilot provider activates a lane
  // only when GitHub publishes a matching raw `-fast` sibling.
  // https://github.blog/changelog/2026-09-22-claude-opus-5-5-is-now-available-in-github-copilot
  // https://docs.github.com/en/copilot/reference/copilot-billing/models-and-pricing
  // https://platform.claude.com/docs/en/models/opus-5-5/overview
  ['claude-opus-5-5', tokenBasePricing({ input_tokens: '4', input_cache_read_tokens: '0.2', input_cache_write_tokens: '5', output_tokens: '20' })],
  // Opus 5.6 launched on 2026-12-21 at Opus 5.5's $4/$20 standard rates with
  // 0.05× cache reads and no Fast mode on the first-party Claude API; Copilot
  // publishes no `-fast` sibling either, so keep this entry Base-only.
  // https://platform.claude.com/docs/en/models/opus-5-6/overview
  // https://platform.claude.com/docs/en/about-claude/pricing
  // https://github.com/anomalyco/models.dev/blob/d4b479899b1bfde691cea9a4e0fd2fc66556a85f/providers/anthropic/models/claude-opus-5-6.toml
  ['claude-opus-5-6', tokenBasePricing({ input_tokens: '4', input_cache_read_tokens: '0.2', input_cache_write_tokens: '5', output_tokens: '20' })],
  // Sonnet 5.6 launched on 2026-12-21 at Sonnet 5.5's $2/$10 standard rates
  // with 0.05× cache reads and no Fast mode.
  // https://platform.claude.com/docs/en/models/sonnet-5-6/overview
  // https://platform.claude.com/docs/en/about-claude/pricing
  // https://github.com/anomalyco/models.dev/blob/823c1309e6884685f36acbb410d640e1a666b5c7/providers/anthropic/models/claude-sonnet-5-6.toml
  ['claude-sonnet-5-6', tokenBasePricing({ input_tokens: '2', input_cache_read_tokens: '0.1', input_cache_write_tokens: '2.5', output_tokens: '10' })],
  // GitHub lists Sonnet 5.5 at Anthropic's standard rates, with no separate
  // Fast lane. The live Copilot catalog already exposes this exact public id.
  // https://docs.github.com/en/copilot/reference/copilot-billing/models-and-pricing
  // https://platform.claude.com/docs/en/models/sonnet-5-5/overview
  ['claude-sonnet-5-5', tokenBasePricing({ input_tokens: '2', input_cache_read_tokens: '0.1', input_cache_write_tokens: '2.5', output_tokens: '10' })],
  ['claude-sonnet-5', tokenBasePricing({ input_tokens: '2', input_cache_read_tokens: '0.2', input_cache_write_tokens: '2.5', output_tokens: '10' })],
  [/^claude-sonnet-4(-[56])?$/, tokenBasePricing({ input_tokens: '3', input_cache_read_tokens: '0.3', input_cache_write_tokens: '3.75', output_tokens: '15' })],
  // GitHub bills Haiku 5.5 at Anthropic's provider list price, with the whole
  // request entering the long-context band above 100,000 input tokens.
  // https://github.blog/changelog/2026-10-07-claude-haiku-5-5-in-github-copilot/
  // https://docs.github.com/en/copilot/reference/copilot-billing/models-and-pricing
  // https://platform.claude.com/docs/en/models/haiku-5-5/overview
  ['claude-haiku-5-5', modelPricing(
    tokenPricingEntry({ input_tokens: '0.1', input_cache_read_tokens: '0.01', input_cache_write_tokens: '0.125', output_tokens: '0.5' }),
    tokenPricingEntry(
      { input_tokens: '0.5', input_cache_read_tokens: '0.05', input_cache_write_tokens: '0.625', output_tokens: '2.5' },
      { inputTokens: { operator: 'gt', value: 100000 } },
    ),
  )],
  ['claude-haiku-4-5', tokenBasePricing({ input_tokens: '1', input_cache_read_tokens: '0.1', input_cache_write_tokens: '1.25', output_tokens: '5' })],
  // Copilot's billing card lists Fable 5.2 GA at Anthropic's standard $8/$40
  // rates with 0.025× cache reads and no separate Fast lane.
  // https://docs.github.com/en/copilot/reference/copilot-billing/models-and-pricing
  // https://platform.claude.com/docs/en/models/fable-5-2/overview
  ['claude-fable-5-2', tokenBasePricing({ input_tokens: '8', input_cache_read_tokens: '0.2', input_cache_write_tokens: '10', output_tokens: '40' })],
  // Fable 5.1 keeps Fable 5's input/output rates and cuts cache reads to
  // 0.025×. GitHub lists no separate Fast lane.
  // https://github.blog/changelog/2026-09-01-claude-fable-5-1-generally-available-in-github-copilot
  // https://docs.github.com/en/copilot/reference/copilot-billing/models-and-pricing
  // https://platform.claude.com/docs/en/models/fable-5-1/overview
  ['claude-fable-5-1', tokenBasePricing({ input_tokens: '10', input_cache_read_tokens: '0.25', input_cache_write_tokens: '12.5', output_tokens: '50' })],
  // GPT-6.3 Astra reached GitHub Copilot GA on 2026-12-11, billed at provider
  // list pricing under usage-based billing. Gradual rollout had not reached
  // the probed enterprise Copilot catalog yet (`gpt-6.3-astra` was absent from
  // `/models` and answered `model_not_supported` on `/responses`), so this
  // entry carries OpenAI's published Standard and Fast (`priority`) rates
  // across both context bands — matching how Copilot bills every GPT-6 model
  // (e.g. `gpt-6.2-astra` quotes the exact same 800/40/1000/4000 and
  // 1600/80/2000/6000 credits/1M bands). The Fast pair becomes reachable only
  // once Copilot publishes a `-fast` raw sibling; OpenAI publishes neither Flex
  // nor Ultrafast for GPT-6.3 Astra. Audio inputs bill at the Standard input /
  // cached-input rates within the normal input token counters.
  // https://github.blog/changelog/2026-12-11-gpt-6-3-astra-in-github-copilot/
  // https://developers.openai.com/api/docs/models/gpt-6.3-astra
  // https://developers.openai.com/api/docs/pricing
  // https://docs.github.com/en/copilot/reference/copilot-billing/models-and-pricing
  // https://github.com/anomalyco/models.dev/blob/b73d94632480f2819a9c61cf9e62751a1480e369/providers/openai/models/gpt-6.3-astra.toml
  ['gpt-6.3-astra', modelPricing(
    tokenPricingEntry({ input_tokens: '8', input_cache_read_tokens: '0.4', input_cache_write_tokens: '10', output_tokens: '40' }),
    tokenPricingEntry({ input_tokens: '16', input_cache_read_tokens: '0.8', input_cache_write_tokens: '20', output_tokens: '60' }, { inputTokens: { operator: 'gt', value: 272000 } }),
    tokenPricingEntry({ input_tokens: '16', input_cache_read_tokens: '0.8', input_cache_write_tokens: '20', output_tokens: '80' }, { serviceTier: 'priority' }),
    tokenPricingEntry({ input_tokens: '32', input_cache_read_tokens: '1.6', input_cache_write_tokens: '40', output_tokens: '120' }, { serviceTier: 'priority', inputTokens: { operator: 'gt', value: 272000 } }),
  )],
  // GPT-6.2 Astra and Sol launched on 2026-11-17, and neither GitHub's
  // changelog nor its pricing reference listed them yet when these entries
  // were written; no Copilot catalog was probed. They therefore carry OpenAI's
  // API rates, the basis GitHub has billed every GPT-6 model at, in both
  // context bands. The Fast pair becomes reachable only once Copilot publishes
  // the conventional `-fast` raw siblings. Ultrafast is left out: Copilot
  // carries per-request lanes in raw-id suffixes and rejects `service_tier` on
  // `/responses`, so no Copilot request can select it.
  // https://developers.openai.com/api/docs/models/gpt-6.2-astra
  // https://developers.openai.com/api/docs/models/gpt-6.2-sol
  // https://developers.openai.com/api/docs/pricing
  // https://docs.github.com/en/copilot/reference/copilot-billing/models-and-pricing
  ['gpt-6.2-astra', modelPricing(
    tokenPricingEntry({ input_tokens: '8', input_cache_read_tokens: '0.4', input_cache_write_tokens: '10', output_tokens: '40' }),
    tokenPricingEntry({ input_tokens: '16', input_cache_read_tokens: '0.8', input_cache_write_tokens: '20', output_tokens: '60' }, { inputTokens: { operator: 'gt', value: 272000 } }),
    tokenPricingEntry({ input_tokens: '16', input_cache_read_tokens: '0.8', input_cache_write_tokens: '20', output_tokens: '80' }, { serviceTier: 'priority' }),
    tokenPricingEntry({ input_tokens: '32', input_cache_read_tokens: '1.6', input_cache_write_tokens: '40', output_tokens: '120' }, { serviceTier: 'priority', inputTokens: { operator: 'gt', value: 272000 } }),
  )],
  ['gpt-6.2-sol', modelPricing(
    tokenPricingEntry({ input_tokens: '2', input_cache_read_tokens: '0.1', input_cache_write_tokens: '2.5', output_tokens: '10' }),
    tokenPricingEntry({ input_tokens: '4', input_cache_read_tokens: '0.2', input_cache_write_tokens: '5', output_tokens: '15' }, { inputTokens: { operator: 'gt', value: 272000 } }),
    tokenPricingEntry({ input_tokens: '4', input_cache_read_tokens: '0.2', input_cache_write_tokens: '5', output_tokens: '20' }, { serviceTier: 'priority' }),
    tokenPricingEntry({ input_tokens: '8', input_cache_read_tokens: '0.4', input_cache_write_tokens: '10', output_tokens: '30' }, { serviceTier: 'priority', inputTokens: { operator: 'gt', value: 272000 } }),
  )],
  // Keep the API-equivalent rates ready for Copilot's eventual catalog entry.
  // A Fast lane becomes selectable only if Copilot publishes a `-fast` sibling;
  // until then these priority selectors cannot be reached through the catalog.
  // https://developers.openai.com/api/docs/models/gpt-6.1-sol
  // https://docs.github.com/en/copilot/reference/ai-models/supported-models
  ['gpt-6.1-sol', modelPricing(
    tokenPricingEntry({ input_tokens: '2', input_cache_read_tokens: '0.1', input_cache_write_tokens: '2.5', output_tokens: '10' }),
    tokenPricingEntry({ input_tokens: '4', input_cache_read_tokens: '0.2', input_cache_write_tokens: '5', output_tokens: '15' }, { inputTokens: { operator: 'gt', value: 272000 } }),
    tokenPricingEntry({ input_tokens: '4', input_cache_read_tokens: '0.2', input_cache_write_tokens: '5', output_tokens: '20' }, { serviceTier: 'priority' }),
    tokenPricingEntry({ input_tokens: '8', input_cache_read_tokens: '0.4', input_cache_write_tokens: '10', output_tokens: '30' }, { serviceTier: 'priority', inputTokens: { operator: 'gt', value: 272000 } }),
  )],
  // GPT-6.1 Terra reached Copilot's catalog with OpenAI's standard and
  // long-context bands quoted in credits, and no `-fast` sibling, so the
  // accelerated lane the vendor sells stays out of this table the same way the
  // base-only Opus 5.5 row keeps its Fast mode out.
  // https://docs.github.com/en/copilot/reference/copilot-billing/models-and-pricing
  // https://developers.openai.com/api/docs/models/gpt-6.1-terra
  // https://developers.openai.com/api/docs/pricing
  ['gpt-6.1-terra', modelPricing(
    tokenPricingEntry({ input_tokens: '1', input_cache_read_tokens: '0.05', input_cache_write_tokens: '1.25', output_tokens: '5' }),
    tokenPricingEntry({ input_tokens: '2', input_cache_read_tokens: '0.1', input_cache_write_tokens: '2.5', output_tokens: '7.5' }, { inputTokens: { operator: 'gt', value: 272000 } }),
  )],
  // Two Copilot accounts began returning GPT-6 Astra on 2026-09-05 and served
  // a real `/responses` request as `model: "gpt-6-astra"` with
  // `service_tier: "default"`. Their catalogs quote exactly OpenAI's standard
  // short/long rates and publish no sibling raw variant, so Copilot gets those
  // two bands only — adding the priority or flex lanes here would claim a
  // GitHub path neither catalog exposes. models.dev has no Astra row yet.
  // https://developers.openai.com/api/docs/models/gpt-6-astra
  // https://openai.com/index/gpt-6-astra/
  ['gpt-6-astra', modelPricing(
    tokenPricingEntry({ input_tokens: '10', input_cache_read_tokens: '1', input_cache_write_tokens: '12.5', output_tokens: '50' }),
    tokenPricingEntry({ input_tokens: '20', input_cache_read_tokens: '2', input_cache_write_tokens: '25', output_tokens: '75' }, { inputTokens: { operator: 'gt', value: 272000 } }),
  )],
  // Copilot already publishes the base GPT-6 Sol and Luna ids. OpenAI's
  // public card prices their accelerated lane at exactly 2x Standard, in both
  // context bands. Keep that lane ready before GitHub adds the conventional
  // `-fast` raw siblings: until then no request can select these entries, and
  // once the siblings appear the existing variant merger will expose them as
  // `service_tier: "priority"` on the public base model.
  // https://github.blog/changelog/2026-09-22-openais-gpt-6-sol-and-gpt-6-luna-now-available
  // https://docs.github.com/en/copilot/reference/copilot-billing/models-and-pricing
  // https://developers.openai.com/api/docs/pricing
  // https://github.com/anomalyco/models.dev/blob/67cb71f2b5ea59a6d076a70a509cdbe663e152c7/providers/openai/models/gpt-6-sol.toml
  // https://github.com/anomalyco/models.dev/blob/67cb71f2b5ea59a6d076a70a509cdbe663e152c7/providers/openai/models/gpt-6-luna.toml
  ['gpt-6-sol', modelPricing(
    tokenPricingEntry({ input_tokens: '2', input_cache_read_tokens: '0.2', input_cache_write_tokens: '2.5', output_tokens: '10' }),
    tokenPricingEntry({ input_tokens: '4', input_cache_read_tokens: '0.4', input_cache_write_tokens: '5', output_tokens: '15' }, { inputTokens: { operator: 'gt', value: 272000 } }),
    tokenPricingEntry({ input_tokens: '4', input_cache_read_tokens: '0.4', input_cache_write_tokens: '5', output_tokens: '20' }, { serviceTier: 'priority' }),
    tokenPricingEntry({ input_tokens: '8', input_cache_read_tokens: '0.8', input_cache_write_tokens: '10', output_tokens: '30' }, { serviceTier: 'priority', inputTokens: { operator: 'gt', value: 272000 } }),
  )],
  ['gpt-6-luna', modelPricing(
    tokenPricingEntry({ input_tokens: '0.1', input_cache_read_tokens: '0.01', input_cache_write_tokens: '0.125', output_tokens: '0.5' }),
    tokenPricingEntry({ input_tokens: '0.2', input_cache_read_tokens: '0.02', input_cache_write_tokens: '0.25', output_tokens: '0.75' }, { inputTokens: { operator: 'gt', value: 272000 } }),
    tokenPricingEntry({ input_tokens: '0.2', input_cache_read_tokens: '0.02', input_cache_write_tokens: '0.25', output_tokens: '1' }, { serviceTier: 'priority' }),
    tokenPricingEntry({ input_tokens: '0.4', input_cache_read_tokens: '0.04', input_cache_write_tokens: '0.5', output_tokens: '1.5' }, { serviceTier: 'priority', inputTokens: { operator: 'gt', value: 272000 } }),
  )],
  // Copilot serves OpenAI's Decisions endpoint under `gpt-6-luna-decisions`
  // while GitHub's billing page lists only chat `gpt-6-luna`. OpenAI bills
  // Decisions at GPT-6 Luna's standard input and prompt-caching rates across
  // both context bands (30m cache writes only; Decisions has no service_tier
  // lane) and does not charge for output tokens.
  // https://developers.openai.com/api/docs/guides/decisions#pricing-and-availability
  // https://developers.openai.com/api/docs/pricing
  // https://developers.openai.com/api/reference/resources/decisions/methods/create
  ['gpt-6-luna-decisions', modelPricing(
    tokenPricingEntry({ input_tokens: '0.1', input_cache_read_tokens: '0.01', input_cache_write_tokens: '0.125' }),
    tokenPricingEntry({ input_tokens: '0.2', input_cache_read_tokens: '0.02', input_cache_write_tokens: '0.25' }, { inputTokens: { operator: 'gt', value: 272000 } }),
  )],
  // GPT-5.6 Sol, and the lane Copilot publishes as the separate raw variant
  // `gpt-5.6-sol-fast` and this table reaches through the merged public id.
  // Rates are OpenAI's published ones for the tier each lane is served at, in
  // keeping with the rest of this table: it records what the same request
  // would have cost at the vendor, not what GitHub charges for it — `gpt-4.1`
  // is quoted here at OpenAI's $2/$0.50/$8 while Copilot serves it for zero.
  //
  // Which lane is which comes from Copilot's own catalog, which quotes models
  // in credits per million tokens (microsoft/vscode names the unit in
  // `agentModelPricing.ts`). Sol is quoted at 200/20/250/1000 and the `-fast`
  // variant at exactly double, and the variant's response reports
  // `service_tier: "priority"` — so the suffixed id is Sol's accelerated
  // lane, which OpenAI sells as Fast mode, and not a second model.
  // https://platform.openai.com/docs/pricing
  // https://github.com/sst/models.dev/blob/0b2318a699fb140b7e568228e05d3212c9f095dc/providers/openai/models/gpt-5.6-sol.toml
  ['gpt-5.6-sol', modelPricing(
    tokenPricingEntry({ input_tokens: '4', input_cache_read_tokens: '0.4', input_cache_write_tokens: '5', output_tokens: '20' }),
    tokenPricingEntry({ input_tokens: '8', input_cache_read_tokens: '0.8', input_cache_write_tokens: '10', output_tokens: '30' }, { inputTokens: { operator: 'gt', value: 272000 } }),
    tokenPricingEntry({ input_tokens: '8', input_cache_read_tokens: '0.8', input_cache_write_tokens: '10', output_tokens: '40' }, { serviceTier: 'priority' }),
    tokenPricingEntry({ input_tokens: '16', input_cache_read_tokens: '1.6', input_cache_write_tokens: '20', output_tokens: '60' }, { serviceTier: 'priority', inputTokens: { operator: 'gt', value: 272000 } }),
  )],
  // Terra and Luna at OpenAI's current standard rates; the values they
  // replace were the launch card OpenAI has since cut, Luna's by a factor of
  // five. Neither publishes a `-fast` sibling in Copilot's catalog, so
  // neither has an accelerated lane to price. Luna is also the one place
  // where Copilot and OpenAI disagree on the long-context boundary rather
  // than the rate — Copilot caps Luna's default band at 200k where OpenAI's
  // card steps every GPT-5.6 model at 272k — and the threshold here follows
  // the rate card it prices against.
  // https://platform.openai.com/docs/pricing
  // https://github.com/sst/models.dev/blob/9b6e58f1e296f12af4d06a04bb216dcf73baba5a/providers/openai/models/gpt-5.6-terra.toml
  ['gpt-5.6-terra', modelPricing(
    tokenPricingEntry({ input_tokens: '2', input_cache_read_tokens: '0.2', input_cache_write_tokens: '2.5', output_tokens: '12' }),
    tokenPricingEntry({ input_tokens: '4', input_cache_read_tokens: '0.4', input_cache_write_tokens: '5', output_tokens: '18' }, { inputTokens: { operator: 'gt', value: 272000 } }),
  )],
  ['gpt-5.6-luna', modelPricing(
    tokenPricingEntry({ input_tokens: '0.2', input_cache_read_tokens: '0.02', input_cache_write_tokens: '0.25', output_tokens: '1.2' }),
    tokenPricingEntry({ input_tokens: '0.4', input_cache_read_tokens: '0.04', input_cache_write_tokens: '0.5', output_tokens: '1.8' }, { inputTokens: { operator: 'gt', value: 272000 } }),
  )],
  // Copilot's live catalog exposes a 1.05M context window for GPT-5.5/5.4;
  // OpenAI reprices the whole request above 272k input tokens.
  // https://web.archive.org/web/20260709205359/https://platform.openai.com/docs/pricing
  ['gpt-5.5', modelPricing(
    tokenPricingEntry({ input_tokens: '5', input_cache_read_tokens: '0.5', output_tokens: '30' }),
    tokenPricingEntry({ input_tokens: '10', input_cache_read_tokens: '1', output_tokens: '45' }, { inputTokens: { operator: 'gt', value: 272000 } }),
  )],
  ['gpt-5.4', modelPricing(
    tokenPricingEntry({ input_tokens: '2.5', input_cache_read_tokens: '0.25', output_tokens: '15' }),
    tokenPricingEntry({ input_tokens: '5', input_cache_read_tokens: '0.5', output_tokens: '22.5' }, { inputTokens: { operator: 'gt', value: 272000 } }),
  )],
  ['gpt-5.4-mini', tokenBasePricing({ input_tokens: '0.75', input_cache_read_tokens: '0.075', output_tokens: '4.5' })],
  ['gpt-5.4-nano', tokenBasePricing({ input_tokens: '0.2', input_cache_read_tokens: '0.02', output_tokens: '1.25' })],
  [/^gpt-5[.][23](-codex)?$/, tokenBasePricing({ input_tokens: '1.75', input_cache_read_tokens: '0.175', output_tokens: '14' })],
  ['gpt-5.1-codex-mini', tokenBasePricing({ input_tokens: '0.25', input_cache_read_tokens: '0.025', output_tokens: '2' })],
  [/^gpt-5[.]1/, tokenBasePricing({ input_tokens: '1.25', input_cache_read_tokens: '0.125', output_tokens: '10' })],
  ['gpt-5-mini', tokenBasePricing({ input_tokens: '0.25', input_cache_read_tokens: '0.025', output_tokens: '2' })],
  [/^gpt-4[.]1/, tokenBasePricing({ input_tokens: '2', input_cache_read_tokens: '0.5', output_tokens: '8' })],
  ['gpt-41-copilot', tokenBasePricing({ input_tokens: '2', input_cache_read_tokens: '0.5', output_tokens: '8' })],
  [/^gpt-4o(-[0-9]{4}-[0-9]{2}-[0-9]{2})?$/, tokenBasePricing({ input_tokens: '2.5', input_cache_read_tokens: '1.25', output_tokens: '10' })],
  ['gpt-4-o-preview', tokenBasePricing({ input_tokens: '2.5', input_cache_read_tokens: '1.25', output_tokens: '10' })],
  [/^gpt-4o-mini/, tokenBasePricing({ input_tokens: '0.15', input_cache_read_tokens: '0.075', output_tokens: '0.6' })],
  [/^gpt-4(-0613)?$/, tokenBasePricing({ input_tokens: '30', output_tokens: '60' })],
  ['gpt-4-0125-preview', tokenBasePricing({ input_tokens: '10', output_tokens: '30' })],
  ['gpt-3.5-turbo', tokenBasePricing({ input_tokens: '0.5', output_tokens: '1.5' })],
  ['gpt-3.5-turbo-0613', tokenBasePricing({ input_tokens: '1.5', output_tokens: '2' })],
  // Google charges higher whole-request rates above 200k input tokens.
  // https://ai.google.dev/gemini-api/docs/pricing
  // https://github.com/sst/models.dev/blob/6dfc39c81b6cd57a91c155aa7b4f68ed1b360da0/providers/google/models/gemini-3.1-pro-preview.toml
  ['gemini-2.5-pro', tokenBasePricing({ input_tokens: '1.25', input_cache_read_tokens: '0.125', output_tokens: '10' })],
  ['gemini-3-flash-preview', tokenBasePricing({ input_tokens: '0.5', input_cache_read_tokens: '0.05', output_tokens: '3' })],
  ['gemini-3.1-pro-preview', modelPricing(
    tokenPricingEntry({ input_tokens: '2', input_cache_read_tokens: '0.2', output_tokens: '12' }),
    tokenPricingEntry({ input_tokens: '4', input_cache_read_tokens: '0.4', output_tokens: '18' }, { inputTokens: { operator: 'gt', value: 200000 } }),
  )],
  ['gemini-3.5-flash', tokenBasePricing({ input_tokens: '1.5', input_cache_read_tokens: '0.15', output_tokens: '9' })],
  // Gemini 3.6, 3.7 and 3.8 Flash share one promotional rate card, halved
  // from the standard $1.50/$0.15/$7.50 through 2026-12-31 and reverting on
  // 2027-01-01 — recheck the trio after that date. All three are among the
  // Gemini 3 models Google excludes from the >200k tier: the Vertex table
  // lists identical rates in both columns, and Copilot's catalog quotes one
  // band whose `long_context` repeats the default. Gemini 3.8 Flash reached
  // GA on 2026-09-02 with this stable id; two Copilot accounts returned the
  // same 1,048,576-token capability and rate metadata.
  // https://ai.google.dev/gemini-api/docs/models/gemini-3.8-flash
  // https://ai.google.dev/gemini-api/docs/pricing#gemini-3.8-flash
  // https://github.com/github/docs/blob/f067ad0f9840f1b4afb5a801a77f74ef70951189/data/tables/copilot/model-release-status.yml
  // https://cloud.google.com/vertex-ai/generative-ai/pricing
  [/^gemini-3\.[678]-flash$/, tokenBasePricing({ input_tokens: '0.75', input_cache_read_tokens: '0.075', output_tokens: '3.75' })],
  // Gemini 4 Argon and Carbon both moved off their half-price launch promo
  // ($2/$0.10/$10) to Google's standard $4/$0.20/$20 rates on 2026-12-01.
  // Argon was deprecated on 2026-12-01, retired on Copilot on 2026-12-14, and
  // routes to Carbon at Carbon rates effective 2026-12-15. All Gemini 4 models
  // (including Gemini Helium, published under the bare `gemini-helium` id on
  // 2026-12-18) share a single flat 1M-token Default band with implicit
  // caching only; Google's 1.25× cache-write charge for Gemini 4 takes effect
  // on 2027-01-12 — recheck these entries after that date. Google sells
  // Batch/Flex/Priority lanes too, but with no published `serviceTier`
  // coordinate for Copilot these entries stay Base-only.
  // https://github.blog/changelog/2026-12-18-gemini-helium-in-github-copilot/
  // https://docs.github.com/en/copilot/reference/copilot-billing/models-and-pricing
  // https://ai.google.dev/gemini-api/docs/pricing#gemini-4-carbon
  // https://ai.google.dev/gemini-api/docs/pricing#gemini-helium
  // https://ai.google.dev/gemini-api/docs/deprecations#gemini-4-models
  // https://ai.google.dev/gemini-api/docs/caching#gemini-4-caching-pricing-changes
  // https://github.com/anomalyco/models.dev/blob/a804b351d0f001138b9031faea6aee7581ef5a59/providers/google/models/gemini-4-argon.toml
  // https://github.com/anomalyco/models.dev/blob/0be56b53872bb867f48ed6d7347695adac68c254/providers/github-copilot/models/gemini-4-carbon.toml
  // https://github.com/anomalyco/models.dev/blob/a6e15179a9bfdc5fd6d77e0d8698f580de437c57/providers/github-copilot/models/gemini-helium.toml
  ['gemini-4-argon', tokenBasePricing({ input_tokens: '4', input_cache_read_tokens: '0.2', output_tokens: '20' })],
  ['gemini-4-carbon', tokenBasePricing({ input_tokens: '4', input_cache_read_tokens: '0.2', output_tokens: '20' })],
  ['gemini-4-hydrogen', tokenBasePricing({ input_tokens: '1.5', input_cache_read_tokens: '0.075', output_tokens: '7.5' })],
  ['gemini-4-neon', tokenBasePricing({ input_tokens: '3', input_cache_read_tokens: '0.15', output_tokens: '15' })],
  ['gemini-helium', tokenBasePricing({ input_tokens: '1.5', input_cache_read_tokens: '0.075', output_tokens: '7.5' })],
  // xAI reprices the whole request at 2× once the prompt reaches 200k tokens.
  // Cached-read is xAI's own published $0.30/$0.60; Copilot's catalog and
  // LiteLLM both carry $0.50/$1.00 for that metric, which the vendor contradicts.
  // https://web.archive.org/web/20260801110442/https://docs.x.ai/developers/pricing
  ['grok-4.5', modelPricing(
    tokenPricingEntry({ input_tokens: '2', input_cache_read_tokens: '0.3', output_tokens: '6' }),
    tokenPricingEntry({ input_tokens: '4', input_cache_read_tokens: '0.6', output_tokens: '12' }, { inputTokens: { operator: 'gte', value: 200000 } }),
  )],
  // Grok 4.6 keeps 4.5's input and output rates and charges more for cached
  // reads. Here xAI, Copilot's catalog and models.dev all publish the same
  // $0.50/$1.00, so this entry carries no counterpart to the cached-read
  // conflict recorded on 4.5 above.
  ['grok-4.6', modelPricing(
    tokenPricingEntry({ input_tokens: '2', input_cache_read_tokens: '0.5', output_tokens: '6' }),
    tokenPricingEntry({ input_tokens: '4', input_cache_read_tokens: '1', output_tokens: '12' }, { inputTokens: { operator: 'gte', value: 200000 } }),
  )],
  // Grok 4.7 retains 4.6's two whole-request context bands. Copilot's live
  // catalog exposes the same 500k limit and `/responses` endpoint, and a
  // direct request through the first production account completed successfully.
  // https://docs.x.ai/developers/models/grok-4-7
  // https://docs.x.ai/developers/pricing
  // https://github.com/anomalyco/models.dev/blob/3d6dcd13b178feed787d98a6c3e5efb9cc4f4c9d/providers/xai/models/grok-4.7.toml
  ['grok-4.7', modelPricing(
    tokenPricingEntry({ input_tokens: '2', input_cache_read_tokens: '0.5', output_tokens: '6' }),
    tokenPricingEntry({ input_tokens: '4', input_cache_read_tokens: '1', output_tokens: '12' }, { inputTokens: { operator: 'gte', value: 200000 } }),
  )],
  [/^grok-code-fast/, tokenBasePricing({ input_tokens: '0.2', output_tokens: '1.5' })],
  ['goldeneye', tokenBasePricing({ input_tokens: '1.25', input_cache_read_tokens: '0.125', output_tokens: '10' })],
  ['raptor-mini', tokenBasePricing({ input_tokens: '0.25', input_cache_read_tokens: '0.025', output_tokens: '2' })],
  ['minimax-m2.5', tokenBasePricing({ input_tokens: '0.3', output_tokens: '1.2' })],
  // Microsoft sells no MAI-Code API, so Copilot's own catalog quote is the
  // only rate surface either of these has; the 1-Flash entry below already
  // reflects it. Unlike its predecessor, 1.1-Flash quotes a cache-write rate.
  // https://github.com/microsoft/vscode/blob/5582533430f001c356c9eb45d2de5faae08e7481/src/vs/platform/agentHost/common/agentModelPricing.ts
  ['mai-code-1.1-flash', tokenBasePricing({ input_tokens: '0.2', input_cache_read_tokens: '0.02', input_cache_write_tokens: '0.25', output_tokens: '1.2' })],
  [/^mai-code-1-flash/, tokenBasePricing({ input_tokens: '0.75', input_cache_read_tokens: '0.075', output_tokens: '4.5' })],
  // MAI Code 2 and MAI Code 2 Flash reached GA on 2026-11-17 at half-price
  // launch promotional rates through 2027-05-17, doubling on 2027-05-17
  // ($1.00/$0.05/$5.00 and $0.10/$0.01/$0.50 respectively) — recheck both
  // after that date. Neither quotes a cache-write rate or a long-context band.
  // https://docs.github.com/en/copilot/reference/copilot-billing/models-and-pricing
  // https://microsoft.ai/news/introducing-mai-code-2-and-mai-code-2-flash/
  // https://github.com/anomalyco/models.dev/blob/cd2f97fc0f772de252385285a3118a8ff170df12/providers/github-copilot/models/mai-code-2.toml
  // https://github.com/anomalyco/models.dev/blob/d6f89810f3c6e55bc21b7aeb72fbe5819df598b2/providers/github-copilot/models/mai-code-2-flash.toml
  ['mai-code-2', tokenBasePricing({ input_tokens: '0.5', input_cache_read_tokens: '0.025', output_tokens: '2.5' })],
  ['mai-code-2-flash', tokenBasePricing({ input_tokens: '0.05', input_cache_read_tokens: '0.005', output_tokens: '0.25' })],
  // Copilot's catalog reports zero token prices for Microsoft-Decision-1 and
  // Microsoft-Decision-1.1 (`microsoft-decision-1-1`) and GitHub's billing page
  // does not list either. Microsoft sells both in Foundry at a single Global
  // Standard input rate of $0.042 / 1M tokens (`Microsoft Decision 1 1M Tokens`
  // and `Decision 1.1 Gl 1M Tokens`) with output tokens included at no charge
  // and no separate cache meter.
  // https://prices.azure.com/api/retail/prices?$filter=productName%20eq%20%27Microsoft%20Decision%20Models%27
  // https://techcommunity.microsoft.com/blog/azure-ai-foundry-blog/introducing-microsoft-decision-1-1-build-faster-more-efficient-ai-applications-w/4573877
  ['microsoft-decision-1', tokenBasePricing({ input_tokens: '0.042' })],
  ['microsoft-decision-1-1', tokenBasePricing({ input_tokens: '0.042' })],
  // GPT Image 2.5 Flare is a preview-gated image model. OpenAI bills its text
  // and image input separately and prices output only in image tokens; the
  // cached image rate has no `BILLING_METRICS` member, so the entry records
  // the text cache rate alone, exactly as the Codex image model does.
  // https://developers.openai.com/api/docs/pricing#image-generation
  ['gpt-image-2.5-flare', modelPricing(
    tokenPricingEntry({
      input_tokens: '5',
      input_cache_read_tokens: '1.25',
      input_image_tokens: '8',
      output_image_tokens: '30',
    }),
  )],
  [/^text-embedding-3-small/, tokenBasePricing({ input_tokens: '0.02', output_tokens: '0' })],
  ['text-embedding-ada-002', tokenBasePricing({ input_tokens: '0.1', output_tokens: '0' })],
  // No rule for `trajectory-compaction`, and none is coming: Copilot quotes
  // its internal compaction helper at zero, but this table records vendor
  // rates rather than Copilot's charges — the same reason `gpt-4.1` above
  // carries OpenAI's price and not the zero Copilot bills for it — and no
  // vendor sells that model.
];

const matchPricing = (publicName: string): ModelPricing | null => {
  for (const [key, pricing] of COPILOT_MODEL_PRICING) {
    if (typeof key === 'string' ? publicName === key : key.test(publicName)) {
      return pricing;
    }
  }
  return null;
};

// Lookup by post-variant-merge public id (e.g. `claude-opus-4-7`).
export const pricingForCopilotPublicModelId = (publicName: string): ModelPricing | null => matchPricing(publicName);
