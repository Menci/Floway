import type { UpstreamRecord } from '../../src/api/types';
import {
  UPSTREAM_OPTION_IDS,
  UPSTREAM_OPTION_SPECS,
  type UpstreamOptionDefaults,
  type UpstreamOptionSpec,
} from '@floway-dev/upstream-shared';

// `UpstreamOptionDefaults` is exhaustive over the option catalog, so it is built
// from that catalog rather than written out: a new option needs no edit here.
const optionDefaults = Object.fromEntries(UPSTREAM_OPTION_IDS.map(id => {
  const spec = UPSTREAM_OPTION_SPECS[id] as UpstreamOptionSpec;
  if (spec.kind === 'boolean') return [id, false];
  if (spec.kind === 'enum') return [id, spec.values[0]];
  if (spec.kind === 'presetOrString') return [id, { preset: spec.presets[0] }];
  if (spec.kind === 'string') return [id, ''];
  return [id, 0];
})) as UpstreamOptionDefaults;

// Everything a record carries that no suite is about. The kind, its config and
// its state come from the caller because the union correlates them; the rest
// is the same for every kind, so a new required field on `UpstreamRecord` is
// one edit here rather than one per suite.
const commonFields = {
  name: 'Upstream',
  enabled: true,
  usage_refresh_interval_minutes: 0,
  sort_order: 1,
  created_at: '',
  updated_at: '',
  option_overrides: {},
  option_defaults: optionDefaults,
  disabled_public_model_ids: [],
  proxy_fallback_list: [],
  model_prefix: null,
  hue: 210,
  modelsCache: { fetchedAt: null, lastError: null, modelCount: null },
} satisfies Omit<UpstreamRecord, 'id' | 'kind' | 'config' | 'state' | 'manual_models'>;

// Distributed over the union so that a kind can only be paired with its own
// config, state, and manual_models, which is what a cast would throw away.
type UpstreamRecordSeed<R = UpstreamRecord> = R extends UpstreamRecord
  ? Omit<R, keyof typeof commonFields | 'id'> & Partial<R>
  : never;

export const upstreamRecord = (id: string, seed: UpstreamRecordSeed): UpstreamRecord => ({
  ...commonFields,
  id,
  ...seed,
}) as UpstreamRecord;
