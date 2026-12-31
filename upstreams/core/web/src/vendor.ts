import type { RefinementCtx } from 'zod';

import { meterDetail, shownPercent } from './lib/signal-helpers';
import type {
  CopyableUpstreamBase,
  UpstreamEditorValues,
  UpstreamSignal,
  UpstreamSignalBuildContext,
  UpstreamWebRecordBase,
} from './types';
import type { UpstreamKind, UpstreamModelConfig } from '@floway-dev/upstream-shared';
import { adaptiveTimeParts } from '@floway-dev/web-lib';

export { ConfigTextField, createUpstreamTranslation, InlineCodeText, OAuthAccountSection, UsageProbeSection } from './editor';

export const resetUntilLabel = (resetAt: string, { locale, now, t }: Pick<UpstreamSignalBuildContext, 'locale' | 'now' | 't'>): string => {
  const parts = adaptiveTimeParts(resetAt, locale, { now, direction: 'any' });
  return parts.isRelative ? parts.text : t('upstreamWeb.signals.until', { date: parts.text });
};

export const meterSignal = (
  { locale, quotaDisplay, t }: Pick<UpstreamSignalBuildContext, 'locale' | 'quotaDisplay' | 't'>,
  { detailLabel, key, label, observedAt, percent, resetAt }: {
    key: string;
    observedAt: string | number | null;
    percent: number;
    resetAt: string | null;
  } & ({ label: string; detailLabel?: never } | { label: string | null; detailLabel: string }),
): UpstreamSignal => ({
  key,
  percent,
  value: shownPercent(t, percent, quotaDisplay),
  label,
  detail: meterDetail(t, detailLabel ?? label, percent, quotaDisplay, resetAt, observedAt, locale),
});

export const cloneUpstreamRecord = <Kind extends UpstreamKind, Config>(
  source: { kind: Kind; config: Config; manual_models: UpstreamModelConfig[] },
  base: CopyableUpstreamBase,
) => ({
  ...base,
  kind: source.kind,
  config: structuredClone(source.config),
  manual_models: structuredClone(source.manual_models),
  state: null,
});

export const oauthAccountsMeta = <
  Kind extends UpstreamKind,
  TRecord extends UpstreamWebRecordBase & { kind: Kind; config: { accounts: unknown[] }; state: { accounts: unknown[] } },
>(kind: Kind) => ({
  isOAuth: true as const,
  supportsUsageRefresh: true as const,
  cloneForCopy: (_source: TRecord, base: CopyableUpstreamBase) => ({
    ...base,
    kind,
    config: { accounts: [] },
    state: { accounts: [] },
  }),
  prepareFormConfig: (record: TRecord): TRecord['config'] => structuredClone(record.config),
  validateForm: (values: UpstreamEditorValues<TRecord['config'], TRecord['state']>, mode: 'create' | 'edit', ctx: RefinementCtx): void => {
    if (mode === 'create' && values.config.accounts.length === 0) {
      ctx.addIssue({ code: 'custom', message: 'upstreamWeb.editor.validation.credential', path: ['config'] });
    }
  },
});
