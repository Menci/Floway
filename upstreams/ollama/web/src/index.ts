import { planLabel } from './account';
import ollamaIconUrl from './assets/ollama.svg?no-inline';
import { OllamaConfig } from './config-section';
import {
  activityCostHint,
  activityCostText,
  includedCreditsHint,
  includedCreditsUsed,
  readWindows,
  type OllamaRecord,
} from './usage';
import { readOllamaAccountUsage, resolveUpstreamMetricDisplays } from '@floway-dev/upstream-ollama-shared';
import {
  defineUpstreamWebRegistration,
  detailText,
  meterDetail,
  shownPercent,
  trimApiKeyConfig,
  windowLengthLabel,
  withApiKeyField,
  type UpstreamSignal,
} from '@floway-dev/upstream-web';
import { dateTime } from '@floway-dev/web-lib';

const OLLAMA_METRIC_LABEL_KEYS = [
  'monitoring.upstreams.series.includedAllowance',
  'monitoring.upstreams.series.includedBalance',
  'monitoring.upstreams.series.past24HoursCost',
  'monitoring.upstreams.series.past30DaysCost',
  'monitoring.upstreams.series.past7DaysCost',
  'monitoring.upstreams.series.purchasedBalance',
  'monitoring.upstreams.series.remaining',
  'monitoring.upstreams.series.sessionRemaining',
  'monitoring.upstreams.series.sessionUsage',
  'monitoring.upstreams.series.usage',
] as const;

export const ollamaWebRegistration = defineUpstreamWebRegistration<OllamaRecord>()({
  kind: 'ollama',
  catalogMode: 'hybrid',
  defaultName: 'Ollama',
  displayName: 'Ollama',
  icon: { kind: 'svg', url: ollamaIconUrl, maskSize: '86% 86%' },
  supportsUsageRefresh: true,
  decisionTarget: { mode: 'fixed', target: { protocol: 'typesafe-systemone' } },
  // A cloud key belongs to an account, and that account says more than the one
  // endpoint every cloud upstream shares. A self-hosted daemon has no account,
  // so its address is the whole identity.
  formatSummary: (record, t) => record.state?.account?.email ?? (record.config.baseUrl || t('upstreamVendors.ollama.summary')),
  formatPlanLabel: planLabel,
  buildSignals: (record, { locale, quotaDisplay, t }) => {
    const probe = record.state?.usageProbe ?? null;
    const observation = probe?.observation ?? null;
    if (observation === null) return [];

    const usage = readOllamaAccountUsage(observation.data);
    const signals: UpstreamSignal[] = readWindows(usage.included).map(item => {
      const label = windowLengthLabel(item.minutes, locale);
      return {
        key: item.key,
        percent: item.percent,
        value: shownPercent(t, item.percent, quotaDisplay),
        label,
        detail: meterDetail(t, label, item.percent, quotaDisplay, item.resetsAt, observation.fetchedAt, locale),
      };
    });

    if (usage.included.kind === 'credits') {
      const included = usage.included;
      const used = includedCreditsUsed(included);
      const percent = included.allowanceUsd === 0 ? 0 : 100 * used / included.allowanceUsd;
      signals.push({
        key: 'included',
        percent,
        value: shownPercent(t, percent, quotaDisplay),
        label: `${activityCostText(quotaDisplay === 'used' ? used : included.balanceUsd)} / ${activityCostText(included.allowanceUsd)}`,
        detail: detailText([includedCreditsHint(included, t, locale), t('upstreamVendors.ollama.editor.usage.resets', { time: dateTime(included.until, locale) })]),
      });
      return signals;
    }

    const cost = usage.activity;
    if (cost.usageUsd !== null && cost.usageUsd !== 0) {
      signals.push({
        key: 'cost',
        percent: null,
        value: activityCostText(cost.usageUsd),
        label: null,
        detail: activityCostHint(cost, t, locale),
      });
    }
    return signals;
  },
  canFetchModelCatalog: config => Boolean(config.baseUrl),
  manualOverridesShadowAuto: () => true,
  usageRefreshRequirement: config => ({
    disabled: config.cloudUsage !== true,
    hintKey: 'upstreamVendors.ollama.usageRefreshRequirement',
  }),
  cloneForCopy: (source, base) => ({
    ...base,
    kind: 'ollama',
    config: structuredClone(source.config),
    manual_models: structuredClone(source.manual_models),
    state: null,
  }),
  prepareFormConfig: record => withApiKeyField(record.config),
  normalizeSubmitConfig: trimApiKeyConfig,
  resolveMetricDisplays: resolveUpstreamMetricDisplays,
  metricLabelKeys: OLLAMA_METRIC_LABEL_KEYS,
  ConfigSection: OllamaConfig,
});
