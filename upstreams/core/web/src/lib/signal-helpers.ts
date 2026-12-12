import type { UpstreamSignal, UpstreamTranslator } from '../types';
import type { QuotaDisplay } from '@floway-dev/protocols/common';
import { dateTime, formatRemaining } from '@floway-dev/web-lib';

// The tooltip carries what the row has no width for -- the window's own name,
// when it resets, when the reading was taken -- one fact per line, so a reading
// whose window and instant are both stated stays readable instead of running into
// one long measure the tooltip then has to wrap on its own.
export const detailText = (parts: (string | null)[]): string =>
  parts.filter(part => part !== null).join('\n');

export const shownPercent = (
  t: UpstreamTranslator,
  usedPercent: number,
  quotaDisplay: QuotaDisplay,
): string =>
  t('upstreams.signals.percent', {
    percent: quotaDisplay === 'used' ? Math.round(usedPercent) : 100 - Math.round(usedPercent),
  });

export const meterDetail = (
  t: UpstreamTranslator,
  label: string,
  usedPercent: number,
  quotaDisplay: QuotaDisplay,
  resetAt: string | null,
  observedAt: string | number | null,
  locale: string,
): string =>
  detailText([
    t(quotaDisplay === 'used' ? 'upstreams.signals.used' : 'upstreams.signals.remaining', {
      label,
      percent: quotaDisplay === 'used' ? Math.round(usedPercent) : 100 - Math.round(usedPercent),
    }),
    resetAt === null ? null : t('upstreams.signals.resets', { time: dateTime(resetAt, locale) }),
    observedAt === null ? null : t('upstreams.signals.observed', { time: dateTime(observedAt, locale) }),
  ]);

// Last on the line: the windows are what an operator reads at a glance, and this
// says how long the wait still has to run rather than when it ends -- an instant
// has to be subtracted from the clock before it means anything.
//
// Each provider decides whether its limit is still running before reaching here,
// so this is handed an instant that has not passed and words the wait it leaves.
export const blockedSignal = (
  until: string,
  t: UpstreamTranslator,
  locale: string,
  now: number,
): UpstreamSignal => ({
  key: 'rate-limited',
  percent: null,
  value: t('upstreams.signals.rateLimited'),
  label: formatRemaining(Date.parse(until) - now, locale),
  detail: t('upstreams.signals.rateLimitedDetail', { time: dateTime(until, locale) }),
  blocked: true,
});
