// What an upstream reports about itself beyond its identity: the live readings
// its own provider decides are worth a glance from the list, without opening
// the editor. Each provider contributes what its upstream actually publishes,
// so an upstream with nothing to report contributes nothing and its row stays
// one line high.

import type { UpstreamRecord } from '../../api/types';
import { type TFunction, useTranslation } from '../../i18n/translation';
import { useUserPreferences } from '../../stores/use-preferences';
import { localizedUpstreamKindLabel, upstreamWebRegistry, useUpstreamWebRegistration } from '../../upstreams';
import type { QuotaDisplay } from '@floway-dev/upstream-shared';
import {
  quotaRingTone,
  type UpstreamSignal,
  type UpstreamTranslator,
  WALL_CLOCK_REFRESH_MS,
} from '@floway-dev/upstream-web';
import { useLocale } from '@floway-dev/web-i18n';
import { useNow } from '@floway-dev/web-lib';
import { ProgressRing } from '@floway-dev/web-ui';
import { Text, Tooltip, makeStyles, mergeClasses } from '@floway-dev/web-winui';

const useStyles = makeStyles({
  // The reading and the window it covers are two steps of the same line, and
  // hovering lifts both together, so the colours are named on the signal and
  // read by the parts. The label's resting alpha is the operator's, not a step
  // of the WinUI text ramp -- its quietest is 0.36, and this line wanted less.
  signal: {
    '--floway-signal-value': 'var(--winui-text-fill-tertiary)',
    '--floway-signal-label': 'rgba(0, 0, 0, 0.25)',
    '@media (prefers-color-scheme: dark)': {
      '--floway-signal-label': 'rgba(255, 255, 255, 0.25)',
    },
    ':hover': {
      '--floway-signal-value': 'var(--winui-text-fill-primary)',
      '--floway-signal-label': 'var(--winui-text-fill-secondary)',
    },
    // The signal is reachable by keyboard for its tooltip, so it answers focus
    // the same way it answers the pointer.
    ':focus-visible': {
      '--floway-signal-value': 'var(--winui-text-fill-primary)',
      '--floway-signal-label': 'var(--winui-text-fill-secondary)',
    },
  },
  // Both switch outright. WinUI eases a control's own fill and nothing else --
  // its foreground crosses instantly -- and a reading is foreground throughout.
  // https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/CommonStyles/Button_themeresources.xaml#L172-L175
  value: { color: 'var(--floway-signal-value)' },
  label: { color: 'var(--floway-signal-label)' },
  // A reading that says the upstream is refusing work outranks its own tone.
  blocked: { color: 'var(--winui-system-fill-critical)' },
});

export type { UpstreamSignal };

// What the upstream connects as: the subscription when it names one, and the
// provider itself when it does not, so every row's second line opens with the
// same kind of fact and no row is blank.
export interface UpstreamReadout {
  plan: string;
  signals: UpstreamSignal[];
}

export const upstreamReadout = (
  record: UpstreamRecord,
  t: TFunction,
  locale: string,
  now: number,
  quotaDisplay: QuotaDisplay,
): UpstreamReadout => {
  const registration = upstreamWebRegistry.find(record.kind);
  const translator = t as unknown as UpstreamTranslator;
  return {
    plan: registration?.formatPlanLabel?.(record) ?? localizedUpstreamKindLabel(record.kind, t, registration),
    signals: registration?.buildSignals?.(record, { t: translator, locale, now, quotaDisplay }) ?? [],
  };
};

export function UpstreamSignals({ record }: { record: UpstreamRecord }) {
  useUpstreamWebRegistration(record.kind);
  const { t } = useTranslation();
  const locale = useLocale();
  const styles = useStyles();
  // A rate limit is stated as the time it still has to run, so the readout
  // counts down on the wall clock rather than only when the record changes.
  const now = useNow(WALL_CLOCK_REFRESH_MS);
  const preferences = useUserPreferences();
  const { plan, signals } = upstreamReadout(record, t, locale, now, preferences.quotaDisplay);

  return <div className="flex items-baseline gap-x-1.5 min-w-0">
    <Text
      size={200}
      className={mergeClasses('text-fui-fg3', signals.length === 0 ? 'min-w-0' : 'flex-none')}
      truncate={signals.length === 0}
      weight="medium"
      wrap={false}
    >
      {signals.length === 0 ? plan : t('upstreamWeb.signals.plan', { plan })}
    </Text>
    {signals.length > 0 && <div className="flex items-baseline gap-x-3 min-w-0">
      {signals.map(signal => <Tooltip content={signal.detail} key={signal.key} relationship="description">
        <span className={mergeClasses('winui-focus-rect inline-flex items-baseline gap-1 min-w-0', styles.signal)} tabIndex={0}>
          {signal.percent !== null && <ProgressRing percent={preferences.quotaDisplay === 'used' ? signal.percent : 100 - signal.percent} tone={quotaRingTone(signal.percent)} />}
          <Text size={200} className={mergeClasses('flex-none tabular-nums', signal.blocked === true ? styles.blocked : styles.value)} weight="medium" wrap={false}>{signal.value}</Text>
          {signal.label !== null && <Text size={200} className={mergeClasses('tabular-nums', styles.label)} truncate wrap={false}>{signal.label}</Text>}
        </span>
      </Tooltip>)}
    </div>}
  </div>;
}
