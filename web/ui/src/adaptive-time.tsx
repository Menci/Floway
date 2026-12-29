import { useLocale } from '@floway-dev/web-i18n';
import {
  adaptiveTimeParts,
  dateTime,
  useNow,
  type AdaptiveTimeParts,
} from '@floway-dev/web-lib';
import { Tooltip, mergeClasses } from '@floway-dev/web-winui';

export const ADAPTIVE_TIME_REFRESH_MS = 60_000;

export interface AdaptiveTimeProps {
  readonly className?: string | undefined;
  readonly direction?: 'past' | 'any' | undefined;
  readonly focusable?: boolean | undefined;
  readonly format?: ((parts: AdaptiveTimeParts, now: number) => string) | undefined;
  readonly intervalMs?: number | undefined;
  readonly style?: Intl.RelativeTimeFormatStyle | undefined;
  readonly tooltip?: boolean | undefined;
  readonly value: string | number;
}

export function AdaptiveTime({
  className,
  direction = 'past',
  focusable,
  format,
  intervalMs = ADAPTIVE_TIME_REFRESH_MS,
  style = 'long',
  tooltip = true,
  value,
}: AdaptiveTimeProps) {
  const locale = useLocale();
  const now = useNow(intervalMs);
  const parts = adaptiveTimeParts(value, locale, { now, direction, style });
  const label = format ? format(parts, now) : parts.text;
  const iso = typeof value === 'string' ? value : new Date(value).toISOString();
  const canFocus = focusable ?? tooltip;

  const element = (
    <time
      className={mergeClasses(canFocus && 'winui-focus-rect', className)}
      dateTime={iso}
      tabIndex={canFocus ? 0 : undefined}
    >
      {label}
    </time>
  );

  if (!tooltip) return element;

  return (
    <Tooltip content={dateTime(value, locale)} relationship="description">
      {element}
    </Tooltip>
  );
}
