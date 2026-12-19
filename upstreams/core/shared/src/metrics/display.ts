import { upstreamMetricIdentityKey, type UpstreamMetricIdentity } from './identity.ts';

export const QUOTA_DISPLAYS = ['remaining', 'used'] as const;

/**
 * How a quota percentage is read: how much of an allowance is left, or how much
 * of it has been spent.
 */
export type QuotaDisplay = (typeof QUOTA_DISPLAYS)[number];

export type UpstreamMetricUnit = 'percent' | 'usd' | 'credits' | 'count' | 'none';

export type UpstreamMetricResetThreshold =
  | { direction: 'used'; full: number }
  | { direction: 'remaining'; full: number | UpstreamMetricIdentity };

export const upstreamMetricAxisPriority = {
  subscriptionQuota: 100,
  remainingQuota: 90,
  includedBalance: 80,
  entitlement: 70,
  activityCost: 60,
  extraUsage: 50,
  purchasedBalance: 40,
  unknown: 0,
} as const;

export interface UpstreamMetricDisplay {
  name: string;
  // Open i18n key resolved and validated by the dashboard catalogue, or null
  // when `name` is raw data rather than prose.
  labelKey: string | null;
  labelValues?: Record<string, string | number>;
  unit: UpstreamMetricUnit;
  axisPriority: number;
  windowSeconds: number | null;
  emptyValue: number | null;
  form: 'line' | 'area';
  /** Stored value or simultaneous allowance reading that signifies a full window. */
  resetThreshold?: UpstreamMetricResetThreshold;
  toDisplayValue: (storedValue: number) => number;
}

export interface UpstreamMetricDisplayOptions {
  // Whether quota values are presented as the amount remaining or the amount
  // used. An upstream applies it to both percentages and absolute quantities.
  quotaDisplay: QuotaDisplay;
}

export interface UpstreamMetricSample extends UpstreamMetricIdentity {
  timestamp: number;
  value: number;
}

export interface UpstreamMetricDisplaySeries {
  identity: UpstreamMetricIdentity;
  display: UpstreamMetricDisplay;
  samples: UpstreamMetricSample[];
}

export interface GroupedUpstreamMetricSamples {
  identity: UpstreamMetricIdentity;
  samples: UpstreamMetricSample[];
}

// A quota percentage whose stored value is `storedDirection` percent.
// `quotaDisplay` decides the display value and the key that names what it
// counts; the upstream supplies the direction it stores, so the
// conversion stays beside the wire format that defines it.
export const quotaPercentDisplay = (
  options: UpstreamMetricDisplayOptions,
  storedDirection: QuotaDisplay,
  display: Omit<UpstreamMetricDisplay, 'toDisplayValue' | 'unit'>,
): UpstreamMetricDisplay => ({
  ...display,
  unit: 'percent',
  toDisplayValue: value => options.quotaDisplay === storedDirection ? value : 100 - value,
});

export const formatUpstreamMetricIdentity = ({ name, labels }: UpstreamMetricIdentity): string => {
  const entries = Object.entries(labels);
  if (entries.length === 0) return name;
  return `${name}{${entries.map(([key, value]) => `${key}=${typeof value === 'string' ? JSON.stringify(value) : String(value)}`).join(',')}}`;
};

export const groupUpstreamMetricSamples = (samples: readonly UpstreamMetricSample[]): GroupedUpstreamMetricSamples[] => {
  const groups = new Map<string, GroupedUpstreamMetricSamples>();
  for (const sample of samples) {
    const id = upstreamMetricIdentityKey(sample);
    const group = groups.get(id);
    if (group === undefined) {
      groups.set(id, { identity: { name: sample.name, labels: sample.labels }, samples: [sample] });
    } else {
      group.samples.push(sample);
    }
  }
  return [...groups.values()];
};

const rawMetricDisplay = (identity: UpstreamMetricIdentity): UpstreamMetricDisplay => ({
  name: formatUpstreamMetricIdentity(identity),
  labelKey: null,
  unit: 'none',
  axisPriority: upstreamMetricAxisPriority.unknown,
  windowSeconds: null,
  emptyValue: null,
  form: 'line',
  toDisplayValue: value => value,
});

export const resolveUpstreamMetricDisplaySeries = (
  samples: readonly UpstreamMetricSample[],
  options: UpstreamMetricDisplayOptions,
  resolve: (identity: UpstreamMetricIdentity, options: UpstreamMetricDisplayOptions) => UpstreamMetricDisplay | null,
): UpstreamMetricDisplaySeries[] => groupUpstreamMetricSamples(samples).map(group => ({
  ...group,
  display: resolve(group.identity, options) ?? rawMetricDisplay(group.identity),
}));
