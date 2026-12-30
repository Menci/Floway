import { z } from 'zod';

import { upstreamMetricIdentitySchema } from '@floway-dev/gateway-contracts';
import { compareDecimalStrings, decimalStringIsZero, parseNonNegativeDecimalString } from '@floway-dev/pricing';

const upstreamId = z.string().min(1);
const userId = z.number().int().positive();
export const quotaIdSchema = z.uuid();

export const quotaResetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.enum(['day', 'week', 'month', 'manual']) }),
  z.object({ kind: z.literal('upstream'), upstreamId, metric: upstreamMetricIdentitySchema }),
]);

const limitUsd = z.string().regex(/^\d{1,18}(?:\.\d{1,12})?$/, { abort: true })
  .transform(value => parseNonNegativeDecimalString(value))
  .refine(value => !decimalStringIsZero(value), 'The limit must be greater than zero');

export const quotaPolicySchema = z.object({
  limitUsd,
  hardLimitUsd: limitUsd.nullish(),
  enforce: z.boolean(),
  reset: quotaResetSchema,
}).refine(policy => policy.hardLimitUsd == null || compareDecimalStrings(policy.hardLimitUsd, policy.limitUsd) >= 0, {
  path: ['hardLimitUsd'],
  message: 'The hard limit must be at least the quota amount',
});

export const createQuotaSchema = quotaPolicySchema.safeExtend({ userId, upstreamId: upstreamId.nullable() });

export const quotaRecordSchema = createQuotaSchema.safeExtend({
  id: quotaIdSchema,
  startsAt: z.number().int().nonnegative(),
  observedCycleStart: z.number().int().nonnegative().optional(),
  spentUsd: z.string().max(2048, { abort: true }).regex(/^(?:0|[1-9]\d*)(?:\.\d*[1-9])?$/, { abort: true }).refine(value => {
    try {
      return compareDecimalStrings(value, '0') >= 0;
    } catch (error) {
      if (error instanceof RangeError || error instanceof TypeError) return false;
      throw error;
    }
  }, 'spentUsd exceeds the supported precision'),
  unpriced: z.boolean(),
});

export type QuotaPolicy = z.infer<typeof quotaPolicySchema>;
export type QuotaRecord = z.infer<typeof quotaRecordSchema>;
export type QuotaReset = z.infer<typeof quotaResetSchema>;
