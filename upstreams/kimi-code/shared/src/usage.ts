import { object, number, timestamp } from './validation.ts';

export interface KimiCodeQuotaWindow {
  id: 'five_hour' | 'weekly' | 'monthly';
  /** Dimensionless fraction consumed, where 1 means the full allowance. */
  usedRatio: number;
  resetsAt: string;
}

// https://github.com/MoonshotAI/kimi-code/blob/2a856a0d412cf1e5f31007547616c42418565efb/apps/kimi-code/src/utils/usage/usage-format.ts#L55-L69
export const KIMI_CODE_WINDOW_SECONDS = { five_hour: 18_000, weekly: 604_800, monthly: null } as const satisfies Record<KimiCodeQuotaWindow['id'], number | null>;

export interface KimiCodeAccountUsage {
  windows: KimiCodeQuotaWindow[];
  /** Code usage as a fraction of the shared monthly allowance, not a second cap. */
  monthlyCodeUsedRatio: number | null;
}

// `usages` holds independently optional ratio pools, and the top-level `usage`
// and `limits` counters may be serialized alongside any combination of them.
// Follow the official client's pool set and display order (5h, weekly,
// monthly), skipping omitted or null pools; a pool that is present must carry
// a valid ratio and reset time. The absolute counters are not token counts.
// https://github.com/MoonshotAI/kimi-code/blob/2a856a0d412cf1e5f31007547616c42418565efb/packages/account/src/managed-usage.ts#L59-L65
// https://github.com/MoonshotAI/kimi-code/blob/2a856a0d412cf1e5f31007547616c42418565efb/packages/account/src/managed-usage.ts#L111-L130
// https://github.com/MoonshotAI/kimi-code/blob/2a856a0d412cf1e5f31007547616c42418565efb/apps/kimi-code/src/utils/usage/usage-format.ts#L55-L69
const WINDOW_FIELDS = [
  ['five_hour', 'limit_5h'],
  ['weekly', 'limit_7d'],
  ['monthly', 'limit_month_total'],
] as const;

// https://github.com/MoonshotAI/kimi-code/blob/2a856a0d412cf1e5f31007547616c42418565efb/packages/account/src/managed-usage.ts#L191-L198
const ratio = (value: unknown, path: string): number => {
  const parsed = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  const result = number(parsed, path);
  if (result < 0) throw new RangeError(`${path} must be nonnegative`);
  return result;
};

const optionalEntry = (value: unknown, path: string): Record<string, unknown> | null =>
  value === undefined || value === null ? null : object(value, path);

// `limit_month_code` is the Code breakdown of `limit_month_total`, reported
// alongside a served monthly pool rather than as a standalone window.
// https://github.com/MoonshotAI/kimi-code/blob/2a856a0d412cf1e5f31007547616c42418565efb/apps/kimi-code/src/utils/usage/usage-format.ts#L71-L77
export const readKimiCodeUsage = (value: unknown): KimiCodeAccountUsage => {
  const body = object(value, 'Kimi Code usages');
  const usages = object(body.usages, 'Kimi Code usages.usages');
  const windows: KimiCodeQuotaWindow[] = [];
  for (const [id, field] of WINDOW_FIELDS) {
    const entry = optionalEntry(usages[field], `Kimi Code usages.${field}`);
    if (entry === null) continue;
    windows.push({
      id,
      usedRatio: ratio(entry.used_ratio, `Kimi Code usages.${field}.used_ratio`),
      resetsAt: timestamp(entry.reset_time, `Kimi Code usages.${field}.reset_time`),
    });
  }
  const code = windows.some(window => window.id === 'monthly')
    ? optionalEntry(usages.limit_month_code, 'Kimi Code usages.limit_month_code')
    : null;
  return {
    windows,
    monthlyCodeUsedRatio: code === null ? null : ratio(code.used_ratio, 'Kimi Code usages.limit_month_code.used_ratio'),
  };
};
