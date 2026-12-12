// One quota bucket. A seat reports three kinds of bucket and both sources spell
// them differently, so nothing but the pair below is safe to read:
//
//   metered      real cap, real consumption.
//   uncapped     `unlimited`. Headers spell it `ent=-1&totRem=-1`; the REST body
//                sets the flag with `entitlement: 0`, so neither number infers it.
//   unavailable  the bucket does not apply to this seat — a free seat's
//                `premium_interactions` comes back `entitlement: 0` with
//                `has_quota: false` and `percent_remaining: 0`. Reading that as
//                consumption renders "0 / 0, 100% used" on a seat that simply
//                has no premium allotment.
//
// `entitlement > 0` separates metered from unavailable on both sources, which is
// why `has_quota` is not projected: the headers have no counterpart for it, so a
// consumer keying off it would work on one source and not the other.
export interface CopilotQuotaDetail {
  entitlement: number;
  overage_count: number;
  overage_permitted: boolean;
  percent_remaining: number;
  quota_remaining: number;
  unlimited: boolean;
}

export interface CopilotQuotaSnapshot {
  // Stamped by us. The headers carry no observation time, and the REST body's
  // `timestamp_utc` is per bucket rather than per snapshot.
  observed_at: string;
  // ISO 8601. The whole seat resets at one instant, so this is snapshot-level
  // even though the headers repeat it on every bucket.
  reset_at: string | null;
  // Keyed by Copilot's `quota_id`. `chat`, `completions`, and
  // `premium_interactions` are what a seat serves today, and `premium_models`
  // appears in the wild, so the id stays an open string: we keep whatever
  // buckets the upstream names rather than pinning a known set.
  quotas: Record<string, CopilotQuotaDetail>;
}
