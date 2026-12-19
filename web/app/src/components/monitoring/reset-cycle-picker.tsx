import { ChevronLeftRegular, ChevronRightRegular } from '@fluentui/react-icons';
import { useEffect, useMemo, useState } from 'react';

import { useTranslation } from '../../i18n/translation';
import { localizeDisplay } from '../upstream-metrics/display-name';
import { isResetRange, type DashboardRange, type DashboardResetRange } from './dashboard-time';
import { metricResolver, readMetricSeries, readResets, resetWindows } from './reset-cycles';
import { upstreamMetricIdentityKey } from '@floway-dev/upstream-shared';
import { numericDate, numericTime } from '@floway-dev/web-lib';
import { Dropdown, PANEL_STACK_CLASS, TooltipIconButton } from '@floway-dev/web-ui';
import { Button, Field, Option, Spinner, Text } from '@floway-dev/web-winui';

export const useResetSupport = (upstreamId: string | null) => {
  const [supported, setSupported] = useState<string>();
  useEffect(() => {
    if (!upstreamId) return;
    const controller = new AbortController();
    void readMetricSeries(upstreamId, controller.signal).then(({ data, error }) => {
      // A failed capability request can be retried by opening the picker.
      if (!controller.signal.aborted) setSupported(error || metricResolver(data.kind) ? upstreamId : undefined);
    });
    return () => controller.abort();
  }, [upstreamId]);
  return supported === upstreamId;
};

interface PickerProps {
  upstreamId: string;
  loadedAt: number;
  range: DashboardRange;
  finish: (next?: DashboardResetRange) => void;
}

export function ResetCyclePicker(props: PickerProps) {
  const { upstreamId, loadedAt, finish } = props;
  const [series, setSeries] = useState<Awaited<ReturnType<typeof readMetricSeries>>>();
  useEffect(() => {
    const controller = new AbortController();
    void readMetricSeries(upstreamId, controller.signal, loadedAt).then(result => {
      if (!controller.signal.aborted) setSeries(result);
    });
    return () => controller.abort();
  }, [loadedAt, upstreamId]);
  const windows = useMemo(() => series?.data && resetWindows(series.data), [series]);
  const { t } = useTranslation();
  const [key, setKey] = useState(isResetRange(props.range) ? upstreamMetricIdentityKey(props.range.metric) : undefined);
  if (!series) return <Spinner size="small" label={t('common.loading')} />;
  if (!windows?.length) return <div className={PANEL_STACK_CLASS}>
    <Text role={series.error ? 'alert' : 'status'}>{series.error?.message ?? t('monitoring.controls.cycle.empty')}</Text>
    <Button onClick={() => finish()}>{t('ui.cancel')}</Button>
  </div>;
  const selected = windows.find(item => item.key === key) ?? windows[0]!;
  const names = windows.map(item => localizeDisplay(item.display, t).name);
  const label = (index: number) => names.indexOf(names[index]!) === names.lastIndexOf(names[index]!) ? names[index]! : windows[index]!.key;
  return <div className={PANEL_STACK_CLASS}>
    <Field label={t('monitoring.controls.cycle.window')}>
      <Dropdown button={{ autoFocus: true }} selectedOptions={[selected.key]} value={label(windows.indexOf(selected))}
        onOptionSelect={(_, data) => setKey(data.optionValue)}>
        {windows.map((item, index) => <Option key={item.key} value={item.key}>{label(index)}</Option>)}
      </Dropdown>
    </Field>
    <CycleNavigator key={selected.key} {...props} window={selected} />
  </div>;
}

const dateTime = (ms: number) => `${numericDate(new Date(ms), true)} ${numericTime(new Date(ms))}`;

function CycleNavigator({ upstreamId, loadedAt, range, window, finish }: PickerProps & { window: ReturnType<typeof resetWindows>[number] }) {
  const { t } = useTranslation();
  const { identity, rule } = window;
  // Keep an extra boundary at each page edge so even a distant URL can be
  // browsed in both directions without fetching all intervening history.
  const [cursor, setCursor] = useState(() => isResetRange(range) && range.end !== null
    && upstreamMetricIdentityKey(range.metric) === window.key ? range.start : undefined);
  const [page, setPage] = useState<{ starts: number[]; index: number; older: boolean; newer: boolean }>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    const controller = new AbortController();
    const read = (before: number, from?: number) => readResets({
      upstream_id: upstreamId, kind: rule.kind, metric: identity, full: rule.full, view: 'history',
      before, ...(from !== undefined && { from }),
    }, controller.signal);
    void Promise.all([read(cursor ?? loadedAt), cursor === undefined ? null : read(loadedAt, cursor)]).then(([past, recent]) => {
      if (controller.signal.aborted) return;
      if (past.error) { setError(past.error.message); return; }
      if (recent?.error) { setError(recent.error.message); return; }
      const newer = recent?.data.starts.toReversed() ?? [];
      setPage({
        starts: [...newer, ...past.data.starts], index: Math.max(0, newer.length - 1),
        older: past.data.hasMore, newer: recent?.data.hasMore ?? false,
      });
    });
    return () => controller.abort();
  }, [cursor, loadedAt, upstreamId, identity, rule]);
  if (error) return <><Text role="alert">{error}</Text><Button onClick={() => finish()}>{t('ui.cancel')}</Button></>;
  if (!page) return <Spinner size="small" label={t('common.loading')} />;
  const { starts, index } = page;
  const start = starts[index];
  const end = starts[index - 1] ?? null;
  const move = (next: number) => {
    if ((page.older && next === starts.length - 1) || (page.newer && next === 0)) {
      setPage(undefined);
      setCursor(starts[next]);
    } else setPage({ ...page, index: next });
  };
  return <>
    {start === undefined ? <Text>{t('monitoring.controls.cycle.empty')}</Text>
      : <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2">
          <TooltipIconButton disabledFocusable={index === starts.length - 1} icon={<ChevronLeftRegular />}
            label={t('monitoring.controls.cycle.older')} onClick={() => move(index + 1)} />
          <div className="text-center" role="status">
            <Text weight="semibold">{page.newer ? t('monitoring.controls.cycle.history') : index === 0 ? t('monitoring.controls.cycle.current')
              : index === 1 ? t('monitoring.controls.cycle.previous') : t('monitoring.controls.cycle.ago', { count: index })}</Text>
            <Text as="p" size={200}>{dateTime(start)} – {dateTime(end ?? loadedAt)}</Text>
          </div>
          <TooltipIconButton disabledFocusable={index === 0} icon={<ChevronRightRegular />}
            label={t('monitoring.controls.cycle.newer')} onClick={() => move(index - 1)} />
        </div>}
    <div className="flex justify-end gap-2">
      <Button onClick={() => finish()}>{t('ui.cancel')}</Button>
      <Button appearance="primary" disabled={start === undefined} onClick={() => {
        if (start !== undefined) finish({ kind: 'reset-cycle', upstreamId, metric: identity, rule, start, end });
      }}>{t('monitoring.controls.cycle.apply')}</Button>
    </div>
  </>;
}
