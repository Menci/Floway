// Response-side `default` (OpenAI), `standard` (Anthropic), and blank values
// identify base service. Other open-string values remain byte-preserving.
// https://developers.openai.com/api/docs/guides/priority-processing
// https://docs.claude.com/en/api/service-tiers
// https://docs.claude.com/en/build-with-claude/fast-mode
export const billableServiceTier = (tier: string | null | undefined): string | null => {
  if (tier == null) return null;
  const normalized = tier.trim().toLowerCase();
  return normalized === '' || normalized === 'default' || normalized === 'standard' ? null : tier;
};

// The complete, canonical view of what an upstream turn cost, read from that
// upstream's own usage in its own protocol. Pricing reads this and nothing
// else — in particular it never reads the usage Floway sends the client, which
// is a wire projection whose protocol may have no field for a bucket we are
// billed for: an Anthropic 1-hour cache write reaching an OpenAI Responses client, or
// a cache-write count or service tier reaching Gemini, which has neither.
//
// Counts are exclusive — `input` excludes `cacheRead` and both cache-write
// buckets — because that is how the buckets are priced, rather than how any
// one protocol happens to report its totals.
export interface BillableUsage {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite1h: number;
  output: number;
  tier?: string;
}
