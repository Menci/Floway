import { useCallback, useEffect, useId, useRef, useState } from 'react';

import { sameDashboardRange, type DashboardPreset, type DashboardRange } from './dashboard-time';
import { useTranslation } from '../../i18n/translation';
import { calendarDate, parseCalendarDate, numericDate } from '@floway-dev/web-lib';
import { CalendarRange, type CalendarRangeSelection } from '@floway-dev/web-ui';
import { ChoiceGroup } from '@floway-dev/web-ui';
import { fluentComponents } from '@floway-dev/web-winui';

const { Popover, PopoverSurface } = fluentComponents;

export function TelemetryTimeRange({ addressOf, ariaLabel, loadedAt, onChange, onEditingChange, range }: {
  addressOf: ((range: DashboardRange) => string) | null;
  ariaLabel: string;
  loadedAt: number;
  onChange: (range: DashboardRange) => void;
  onEditingChange: (editing: boolean) => void;
  range: DashboardRange;
}) {
  const { t } = useTranslation();
  const popupId = useId();
  const [draft, setDraft] = useState<CalendarRangeSelection>(typeof range === 'string' ? { start: null, end: null } : range);
  const [editing, setEditing] = useState(false);
  const [session, setSession] = useState({ serial: 0, date: typeof range === 'string' ? calendarDate(new Date(loadedAt)) : range.start });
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
  const begin = () => {
    if (editingRef.current) return;
    const selection = typeof range === 'string' ? { start: null, end: null } : range;
    setDraft(selection);
    setSession(current => ({ serial: current.serial + 1, date: typeof range === 'string' ? calendarDate(new Date(loadedAt)) : range.start }));
    editingRef.current = true;
    setEditing(true);
    onEditingChange(true);
  };
  const select = (selection: CalendarRangeSelection) => {
    setDraft(selection);
    if (selection.start === null || selection.end === null) return;
    close();
    anchor?.focus({ preventScroll: true });
    const next = { start: selection.start, end: selection.end };
    if (!sameDashboardRange(range, next)) onChange(next);
  };
  useEffect(() => {
    if (!editing) return;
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
  }, [close, editing, owns]);
  const showCaption = typeof range !== 'string';
  const formatEndpoint = (date: string) => numericDate(parseCalendarDate(date), true);
  return <div className="floway-telemetry-range" ref={groupRef}>
    <div className="floway-telemetry-range-caption">
      {typeof range !== 'string' && <button aria-label={t('monitoring.controls.range.choose')} className="floway-telemetry-range-caption-button winui-focus-rect" onClick={begin} type="button">
        {formatEndpoint(range.start)}{' - '}{formatEndpoint(range.end)}
      </button>}
    </div>
    <ChoiceGroup ariaLabel={ariaLabel} items={[
      { value: 'today', label: t('monitoring.controls.range.oneDay'), ...(addressOf === null ? { button: true } : { to: addressOf('today') }) },
      { value: '7d', label: t('monitoring.controls.range.sevenDays'), ...(addressOf === null ? { button: true } : { to: addressOf('7d') }) },
      { value: '30d', label: t('monitoring.controls.range.thirtyDays'), ...(addressOf === null ? { button: true } : { to: addressOf('30d') }) },
      { value: 'custom', label: t('monitoring.controls.range.custom'), button: true, elementRef: setAnchorRef, ariaExpanded: editing, ariaControls: popupId },
    ]} onChange={value => {
      if (value === 'custom') begin();
      else { close(); onChange(value as DashboardPreset); }
    }} value={editing || showCaption ? 'custom' : range as DashboardPreset} />
    <Popover open={editing} onOpenChange={(event, data) => {
      if (data.open) return;
      if (event.type === 'keydown' && 'key' in event && event.key === 'Escape') close();
      else if (!owns(event.target)) close();
    }} positioning={{ ...(anchor === null ? {} : { target: anchor }), position: 'below', align: 'end', fallbackPositions: ['above'] }}>
      <PopoverSurface aria-label={t('monitoring.controls.range.choose')} className="floway-date-range-surface" id={popupId} ref={surfaceRef}>
        <CalendarRange autoFocus displayDate={session.date} key={session.serial} onChange={select} value={draft} />
      </PopoverSurface>
    </Popover>
  </div>;
}
