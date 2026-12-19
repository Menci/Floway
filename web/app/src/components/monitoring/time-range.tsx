import { useCallback, useEffect, useId, useRef, useState } from 'react';

import { useTranslation } from '../../i18n/translation';
import { dashboardInterval, isResetRange, sameDashboardRange, type DashboardPreset, type DashboardRange } from './dashboard-time';
import { ResetCyclePicker, useResetSupport } from './reset-cycle-picker';
import { calendarDate, parseCalendarDate, numericDate, numericDateTime } from '@floway-dev/web-lib';
import { ChoiceGroup } from '@floway-dev/web-ui';
import { CalendarRange, type CalendarRangeSelection } from '@floway-dev/web-ui/calendar-range';
import { Popover, PopoverSurface } from '@floway-dev/web-winui';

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
  const supported = useResetSupport(resetUpstreamId);
  const cycle = isResetRange(range) ? range : null;
  const calendar = typeof range === 'string' || isResetRange(range) ? null : range;
  const [cycleAnchor, setCycleAnchor] = useState<HTMLElement | null>(null);
  const [pickingCycle, setPickingCycle] = useState(false);
  const [draft, setDraft] = useState<CalendarRangeSelection>(calendar ?? { start: null, end: null });
  const [editing, setEditing] = useState(false);
  const [session, setSession] = useState({ serial: 0, date: calendar?.start ?? calendarDate(new Date(loadedAt)) });
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const groupRef = useRef<HTMLDivElement>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const editingRef = useRef(false);
  const setAnchorRef = useCallback((element: HTMLElement | null) => setAnchor(element), []);
  const owns = useCallback((target: EventTarget | null) => target instanceof Node && (
    groupRef.current?.contains(target) === true || surfaceRef.current?.contains(target) === true
  ), []);
  const close = useCallback(() => {
    if (!editingRef.current) return;
    editingRef.current = false;
    setEditing(false);
    onEditingChange(false);
  }, [onEditingChange]);
  const begin = (pickCycle = false) => {
    if (editingRef.current && pickingCycle === pickCycle) return;
    setPickingCycle(pickCycle);
    const selection = calendar ?? { start: null, end: null };
    setDraft(selection);
    setSession(current => ({ serial: current.serial + 1, date: calendar?.start ?? calendarDate(new Date(loadedAt)) }));
    editingRef.current = true;
    setEditing(true);
    onEditingChange(true);
  };
  const finish = (next?: DashboardRange) => {
    close();
    (pickingCycle ? cycleAnchor : anchor)?.focus({ preventScroll: true });
    if (next && !sameDashboardRange(range, next)) onChange(next);
  };
  const select = (selection: CalendarRangeSelection) => {
    setDraft(selection);
    if (selection.start === null || selection.end === null) return;
    finish({ start: selection.start, end: selection.end });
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
  const target = pickingCycle ? cycleAnchor : anchor;
  const interval = cycle && dashboardInterval(cycle, loadedAt);
  const formatEndpoint = (date: string) => numericDate(parseCalendarDate(date), true);
  return <div className="floway-monitoring-range" data-cycles={supported || !!cycle || undefined} ref={groupRef}>
    <div className="floway-monitoring-range-caption">
      {cycle && interval && <button aria-label={t('monitoring.controls.cycle.choose')} className="floway-monitoring-range-caption-button winui-focus-rect"
        title={t('monitoring.controls.cycle.hours', { start: numericDateTime(new Date(interval.start)), end: numericDateTime(new Date(interval.end)) })}
        onClick={() => begin(true)} type="button">
        {numericDateTime(new Date(cycle.start))} – {numericDateTime(new Date(cycle.end ?? loadedAt))}
      </button>}
      {calendar && <button aria-label={t('monitoring.controls.range.choose')} className="floway-monitoring-range-caption-button winui-focus-rect" onClick={() => begin()} type="button">
        {formatEndpoint(calendar.start)}{' - '}{formatEndpoint(calendar.end)}
      </button>}
    </div>
    <ChoiceGroup ariaLabel={ariaLabel} items={[
      { value: 'today', label: t('monitoring.controls.range.oneDay'), ...(addressOf === null ? { button: true } : { to: addressOf('today') }) },
      { value: '7d', label: t('monitoring.controls.range.sevenDays'), ...(addressOf === null ? { button: true } : { to: addressOf('7d') }) },
      { value: '30d', label: t('monitoring.controls.range.thirtyDays'), ...(addressOf === null ? { button: true } : { to: addressOf('30d') }) },
      ...(!supported && !cycle ? [] : [{
        value: 'reset-cycle', label: t('monitoring.controls.cycle.label'), button: true, elementRef: setCycleAnchor,
        ariaExpanded: editing && pickingCycle, ariaControls: popupId,
      }]),
      { value: 'custom', label: t('monitoring.controls.range.custom'), button: true, elementRef: setAnchorRef, ariaExpanded: editing && !pickingCycle, ariaControls: popupId },
    ]} onChange={value => {
      if (value === 'custom' || value === 'reset-cycle') begin(value === 'reset-cycle');
      else { close(); onChange(value as DashboardPreset); }
    }} value={editing ? pickingCycle ? 'reset-cycle' : 'custom' : selected} />
    <Popover open={editing} trapFocus={pickingCycle} onOpenChange={(event, data) => {
      if (data.open) return;
      if (event.type === 'keydown' && 'key' in event && event.key === 'Escape') close();
      else if (!owns(event.target)) close();
    }} positioning={{ ...(target === null ? {} : { target }), position: 'below', align: 'end', fallbackPositions: ['above'] }}>
      <PopoverSurface aria-label={t(pickingCycle ? 'monitoring.controls.cycle.choose' : 'monitoring.controls.range.choose')}
        className={pickingCycle ? 'floway-reset-cycle-surface' : 'floway-date-range-surface'} id={popupId} ref={surfaceRef}>
        {!pickingCycle ? <CalendarRange autoFocus displayDate={session.date} key={session.serial} onChange={select} value={draft} />
          : editing && resetUpstreamId !== null && <ResetCyclePicker key={session.serial} upstreamId={resetUpstreamId} loadedAt={loadedAt} range={range} finish={finish} />}
      </PopoverSurface>
    </Popover>
  </div>;
}
