import { useCallback, useEffect, useId, useRef, useState } from 'react';

import { useTranslation } from '../../i18n/translation';
import { isResetRange, resetCycleHours, sameDashboardRange, type DashboardPreset, type DashboardRange } from './dashboard-time';
import { ResetCyclePicker } from './reset-cycle-picker';
import { calendarDate, parseCalendarDate, numericDate, numericDateTime } from '@floway-dev/web-lib';
import { ChoiceGroup } from '@floway-dev/web-ui';
import { CalendarRange, type CalendarRangeSelection } from '@floway-dev/web-ui/calendar-range';
import { ScrollArea } from '@floway-dev/web-ui/scroll-area';
import { Popover, PopoverSurface, Tooltip } from '@floway-dev/web-winui';

type Picker =
  | { kind: 'custom'; date: string; draft: CalendarRangeSelection }
  | { kind: 'reset-cycle'; upstreamId: string; loadedAt: number; range: DashboardRange };

export function MonitoringTimeRange({ addressOf, ariaLabel, loadedAt, onChange, onEditingChange, range, resetUpstreamId = null }: {
  addressOf: ((range: DashboardRange) => string) | null;
  ariaLabel: string;
  loadedAt: number;
  onChange: (range: DashboardRange) => void;
  onEditingChange: (editing: boolean) => void;
  range: DashboardRange;
  resetUpstreamId?: string | null;
}) {
  const { t } = useTranslation();
  const popupId = useId();
  const cycle = isResetRange(range) && range.upstreamId === resetUpstreamId ? range : null;
  const calendar = typeof range === 'string' || isResetRange(range) ? null : range;
  const [picker, setPicker] = useState<Picker | null>(null);
  if (picker?.kind === 'reset-cycle' && picker.upstreamId !== resetUpstreamId) setPicker(null);
  const editing = picker !== null;
  const pickingCycle = picker?.kind === 'reset-cycle';
  const [cycleAnchor, setCycleAnchor] = useState<HTMLElement | null>(null);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const target = pickingCycle ? cycleAnchor : anchor;
  const groupRef = useRef<HTMLDivElement>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const owns = useCallback((target: EventTarget | null) => target instanceof Node && (
    groupRef.current?.contains(target) === true || surfaceRef.current?.contains(target) === true
  ), []);
  useEffect(() => {
    if (!editing) return;
    onEditingChange(true);
    return () => onEditingChange(false);
  }, [editing, onEditingChange]);
  const close = useCallback(() => setPicker(null), []);
  const begin = (kind: Picker['kind']) => {
    if (picker?.kind === kind) return;
    if (kind === 'custom') {
      setPicker({ kind, date: calendar?.start ?? calendarDate(new Date(loadedAt)), draft: calendar ?? { start: null, end: null } });
    } else if (resetUpstreamId !== null) {
      // An in-flight refresh must not move the cycle being previewed.
      setPicker({ kind, upstreamId: resetUpstreamId, loadedAt, range });
    }
  };
  const finish = (next?: DashboardRange) => {
    close();
    target?.focus({ preventScroll: true });
    if (next && !sameDashboardRange(range, next)) onChange(next);
  };
  const select = (draft: CalendarRangeSelection) => {
    if (draft.start !== null && draft.end !== null) finish({ start: draft.start, end: draft.end });
    else if (picker?.kind === 'custom') setPicker({ ...picker, draft });
  };
  useEffect(() => {
    if (!editing || pickingCycle) return;
    // WebKit can blur a calendar button before click without focusing another
    // element. Dismiss only when a press or focus actually lands outside.
    const outside = (event: PointerEvent | FocusEvent) => {
      if (!owns(event.target)) close();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || (event.target !== document.body && !owns(event.target))) return;
      event.preventDefault();
      event.stopPropagation();
      close();
    };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', outside, true);
    document.addEventListener('keydown', escape, true);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('focusin', outside, true);
      document.removeEventListener('keydown', escape, true);
    };
  }, [close, editing, owns, pickingCycle]);
  const selected = typeof range === 'string' ? range : cycle ? 'reset-cycle' : 'custom';
  const interval = cycle && resetCycleHours(cycle, loadedAt);
  const formatEndpoint = (date: string) => numericDate(parseCalendarDate(date), true);
  return <div className="floway-monitoring-range" ref={groupRef}>
    <div className="floway-monitoring-range-caption">
      {cycle && interval && <Tooltip relationship="description" content={t('monitoring.controls.cycle.hours', {
        start: numericDateTime(new Date(interval.start)), end: numericDateTime(new Date(interval.end)),
      })}>
        <button aria-label={t('monitoring.controls.cycle.choose')} className="floway-monitoring-range-caption-button winui-focus-rect" onClick={() => begin('reset-cycle')} type="button">
          {numericDateTime(new Date(cycle.start))} – {numericDateTime(new Date(cycle.end ?? loadedAt))}
        </button>
      </Tooltip>}
      {calendar && <button aria-label={t('monitoring.controls.range.choose')} className="floway-monitoring-range-caption-button winui-focus-rect" onClick={() => begin('custom')} type="button">
        {formatEndpoint(calendar.start)}{' - '}{formatEndpoint(calendar.end)}
      </button>}
    </div>
    <ChoiceGroup ariaLabel={ariaLabel} items={[
      { value: 'today', label: t('monitoring.controls.range.oneDay'), ...(addressOf === null ? { button: true } : { to: addressOf('today') }) },
      { value: '7d', label: t('monitoring.controls.range.sevenDays'), ...(addressOf === null ? { button: true } : { to: addressOf('7d') }) },
      { value: '30d', label: t('monitoring.controls.range.thirtyDays'), ...(addressOf === null ? { button: true } : { to: addressOf('30d') }) },
      ...(resetUpstreamId === null ? [] : [{
        value: 'reset-cycle', label: t('monitoring.controls.cycle.label'), button: true, elementRef: setCycleAnchor,
        ariaExpanded: pickingCycle, ariaControls: popupId,
      }]),
      { value: 'custom', label: t('monitoring.controls.range.custom'), button: true, elementRef: setAnchor, ariaExpanded: picker?.kind === 'custom', ariaControls: popupId },
    ]} onChange={value => {
      if (value === 'custom' || value === 'reset-cycle') begin(value);
      else { close(); onChange(value as DashboardPreset); }
    }} value={picker?.kind ?? selected} />
    <Popover open={editing} trapFocus={pickingCycle} onOpenChange={(event, data) => {
      if (data.open) return;
      if (event.type === 'keydown' && 'key' in event && event.key === 'Escape') finish();
      else if (!owns(event.target)) close();
    }} positioning={{
      ...(target === null ? {} : { target }), position: 'below', align: 'end', fallbackPositions: ['above'],
      // Keep the same viewport clearance as other flyouts without taking their alignment or offset.
      // https://github.com/Menci/Floway/blob/70d4cbbe37c340c1b8233ce3a0289f2824701fac/web/ui/src/searchable-menu-flyout.tsx#L31-L37
      ...(pickingCycle && { autoSize: 'height', overflowBoundaryPadding: 8 }),
    }}>
      <PopoverSurface aria-label={t(pickingCycle ? 'monitoring.controls.cycle.choose' : 'monitoring.controls.range.choose')}
        className={pickingCycle ? 'floway-reset-cycle-surface !p-0' : 'floway-date-range-surface'} id={popupId} ref={surfaceRef}>
        {picker?.kind === 'custom' && <CalendarRange autoFocus displayDate={picker.date} onChange={select} value={picker.draft} />}
        {pickingCycle && <ScrollArea axes="vertical" noTabIndex contentClassName="p-[var(--floway-panel-inset)]">
          <ResetCyclePicker upstreamId={picker.upstreamId} loadedAt={picker.loadedAt} range={picker.range} finish={finish} />
        </ScrollArea>}
      </PopoverSurface>
    </Popover>
  </div>;
}
