---
name: fetching-models-pricing
description: Refresh upstream model pricing for Floway, including API-equivalent subscription valuation and Ollama official standard rates. Manual research procedure; no script.
---

# Fetching Models Pricing

Maintain the per-token rate cards in:

| Upstream | Table | Live catalog | Preferred rate source |
|---|---|---|---|
| Copilot | `packages/upstream-copilot/src/pricing.ts` | Copilot `/models` | model vendor's first-party API |
| ChatGPT | `packages/upstream-chatgpt/src/pricing.ts` | authenticated `/codex/models` | OpenAI API pricing |
| Claude Code | `packages/upstream-claude-code/src/pricing.ts` | authenticated Anthropic `/v1/models` | Anthropic API pricing |
| Kimi Code | `packages/upstream-kimi-code/src/pricing.ts` | Kimi Code `/models` | Moonshot API pricing |
| Ollama | `packages/upstream-ollama/src/pricing.ts` | `/api/tags` + `/api/show` | Ollama official standard rates; vendor/host valuation for other models |

Copilot, ChatGPT, Claude Code and Kimi Code use API-equivalent valuation. Ollama uses its
published standard token rates for covered models and retains vendor/host
valuation for other models. These are request estimates; account consumption
from `/api/usage` includes Ollama billing adjustments such as off-peak discounts.

`ModelPricing.entries[].rates` stores decimal-string USD prices per one base
`BillingMetric` unit. The ten-member `BILLING_METRICS` array in
`packages/protocols/src/common/pricing.ts` owns the complete metric domain, and
`BillingMetric` is derived from it. Read the array rather than copying its
members into this procedure; each upstream table may price only the defensible
subset for a model.

## Procedure

1. Fetch the upstream's live catalog and diff its ids against the table's
   string and RegExp keys. Record new, retired, and renamed models.
2. Find a defensible rate source for every new id:
   - For Ollama, prefer its own published standard rates at https://ollama.com/pricing; verify cloud aliases against official model tag pages.
   - Otherwise prefer the model vendor's first-party API.
   - For open weights with no vendor API, use the cheapest credible commodity
     host that publishes the required metrics.
   - For retired versions, use a permalink or dated archive from when that
     version was current.
3. Cross-check at least two sources. models.dev remains useful as an independent
   comparison under its external `cost` field:

   ```bash
   curl -s https://models.dev/api.json | jq '.<provider>.models["<id>"].cost'
   ```

   OpenRouter prices below first-party rates are usually mirror-host prices,
   not the canonical vendor rate.
4. Author pricing with the token-rate conversion helpers and decimal strings:

   ```ts
   import {
     modelPricing,
     tokenBasePricing,
     tokenPricingEntry,
     type PriceVector,
   } from '@floway-dev/protocols/common';

   const EXAMPLE_BASE_RATES = {
     input_tokens: '1',
     input_cache_read_tokens: '0.1',
     output_tokens: '10',
   } satisfies PriceVector;

   const EXAMPLE_PRIORITY_RATES = {
     input_tokens: '2',
     input_cache_read_tokens: '0.2',
     output_tokens: '20',
   } satisfies PriceVector;

   export const BASE_ONLY_PRICING = tokenBasePricing(EXAMPLE_BASE_RATES);

   export const TIERED_PRICING = modelPricing(
     tokenPricingEntry(EXAMPLE_BASE_RATES),
     tokenPricingEntry(EXAMPLE_PRIORITY_RATES, { serviceTier: 'priority' }),
   );
   ```

   The numbers above are placeholders. Published token rate cards are normally
   USD per million tokens. `tokenPricingEntry` and `tokenBasePricing` apply the
   existing `perMillionTokenRates` conversion, so their resulting `PriceVector`
   values are USD per base token. Do not divide manually or pass number literals.
   Follow `packages/upstream-chatgpt/src/pricing.ts` for a complete production
   example instead of copying a rate vector into this skill.

   `collectModelPricingIssues` in
   `packages/protocols/src/common/pricing.ts` enforces the structural invariants
   below, including Base count, matching rate metrics, selector uniqueness, and
   threshold-operator consistency. The source-quality rules still require
   human judgment.

   - Declare exactly one Base entry without a selector.
   - Give every entry the same metrics as Base.
   - Never merge entries or inherit individual cache/image rates from another
     metric. A metric absent from Base is unpriced everywhere.
   - Treat `serviceTier` as an open-string equality coordinate.
   - Treat `inputTokens` `gt` / `gte` thresholds as whole-request bands, not
     marginal token buckets.
   - Threshold-only entries are global. Thresholds combined with equality
     coordinates apply only inside that exact scope. Runtime selects the
     highest matching global or scoped threshold, then performs one exact rate
     lookup.
   - A missing exact selector uses the whole Base vector. Do not synthesize an
     undocumented Cartesian combination.
   - Return `null` when no defensible price exists. Never extrapolate from an
     adjacent version or similarly named model.
5. Increment `MODEL_CATALOG_REVISION` in
   `packages/gateway/src/repo/models-cache-contract.ts`. Static pricing
   is serialized inside cached `UpstreamModel` rows; a mismatch makes every
   older row cold before TTL evaluation.
6. Add boundary tests for exact ids, aliases, dated releases, RegExp coverage,
   threshold edges, Base fallback, and the per-base-unit result through
   `priceRequest`.
7. Run the affected upstream tests, their typecheck, and lint over the changed files.
   CI owns the complete suite.
8. If an existing rate changed, use `$backfill-usage-pricing` for the intended
   historical usage slice. Catalog revisioning changes future snapshots; it
   does not rewrite recorded `unit_price` values.

## Catalog Revision Policy

`MODEL_CATALOG_REVISION` versions the complete persisted `UpstreamModel`
contract, not only pricing tables. Increment it for any code change that alters
code-derived catalog metadata or its serialized representation. Upstream-only
catalog changes do not require a bump because normal TTL refreshes fetch them.

The revision is global by design. A mismatch blocks on a fresh fetch and never
falls back to the incompatible stored row. Successful fetches overwrite the row
with the current revision; failed fetches leave the old row present but
ineligible.

## Upstream Identity

- Copilot pricing is keyed by the public id that survives variant merging:
  catalog projection merges the raw `-high`, `-xhigh`, `-1m`, and `-fast`
  variants first, and `pricingForCopilotPublicModelId` is a plain table match
  over anchored keys that normalizes nothing itself.
- Claude Code resolves pricing from the de-dated public model id after
  `aliasFromApiId` strips any `-YYYYMMDD` revision suffix.
- Kimi Code uses the final public family id after lane merging. Its opaque
  `kimi-for-coding` channel and `-highspeed` sibling name different model versions.
- ChatGPT and Ollama use the upstream model slug directly (with Ollama manual
  models falling back through their configured `upstreamModelId` when no manual
  pricing is set).

## Source Cautions

- Ignore LiteLLM's zero-valued `ollama/*` entries; those are placeholders, not
  market prices.
- Ollama legacy subscribers still use session/weekly limits. Identify billing
  mode from `/api/balance`, not the tier name. Its inference APIs report cached
  token counts; keep their normal protocol accounting. Standard-rate estimates
  do not infer peak/off-peak billing from a response service tier.
- Do not use a cheaper OpenRouter mirror when the vendor itself sells the
  model; that is another host's price.
- Verify ambiguous version names against release notes before sharing a rate.
- Keep a permalink or stable official URL beside every vendor constant and
  document non-obvious source choices next to the table entry.
