import { ChevronLeftRegular, ChevronRightRegular } from '@fluentui/react-icons';
import { useEffect, useMemo, useState } from 'react';

import { useTranslation } from '../../i18n/translation';
import { useUpstreamWebRegistration } from '../../upstreams';
import { upstreamMetricDisplayName } from '../upstream-metrics/display-name';
import { isResetRange, type DashboardRange, type DashboardResetRange } from './dashboard-time';
import { loadResetPage, readMetricSeries, resetWindows, type ResetWindow } from './reset-cycles';
import { upstreamMetricIdentityKey } from '@floway-dev/upstream-shared';
import { numericDate, numericTime } from '@floway-dev/web-lib';
import { Dropdown, PANEL_STACK_CLASS, TIGHT_STACK_CLASS, TooltipIconButton } from '@floway-dev/web-ui';
import { Button, Field, Option, Spinner, Text } from '@floway-dev/web-winui';

const useMetricSeries = (upstreamId: string | null, before?: number) => {
  const [series, setSeries] = useState<{ id: string; before: number | undefined; result: Awaited<ReturnType<typeof readMetricSeries>> }>();
  useEffect(() => {
    if (!upstreamId) return;
    const controller = new AbortController();
    void readMetricSeries(upstreamId, controller.signal, before).then(result => {
      if (!controller.signal.aborted) setSeries({ id: upstreamId, before, result });
    });
    return () => controller.abort();
  }, [upstreamId, before]);
  return series?.id === upstreamId && series.before === before ? series.result : undefined;
};

export const useResetUpstreamId = (upstreamId: string | null, range: DashboardRange) => {
  const applied = isResetRange(range) && range.upstreamId === upstreamId;
  const series = useMetricSeries(applied ? null : upstreamId);
  const registration = useUpstreamWebRegistration(series?.data?.kind ?? null);
  // A failed capability request can be retried by opening the picker.
  return applied || series?.error || registration?.resolveMetricDisplays ? upstreamId : null;
};

interface PickerProps {
  upstreamId: string;
  loadedAt: number;
  range: DashboardRange;
  finish: (next?: DashboardResetRange) => void;
}

export function ResetCyclePicker(props: PickerProps) {
  const { upstreamId, loadedAt, finish } = props;
  const series = useMetricSeries(upstreamId, loadedAt);
  const windows = useMemo(() => series?.data && resetWindows(series.data), [series]);
  const { t } = useTranslation();
  const [key, setKey] = useState(() => isResetRange(props.range) ? upstreamMetricIdentityKey(props.range.metric) : undefined);
  if (!series) return <Spinner size="small" label={t('common.loading')} />;
  if (!windows?.length) return <div className={PANEL_STACK_CLASS}>
    <Text role={series.error ? 'alert' : 'status'}>{series.error?.message ?? t('monitoring.controls.cycle.empty')}</Text>
    <Button autoFocus onClick={() => finish()}>{t('ui.cancel')}</Button>
  </div>;
  const selected = windows.find(item => item.key === key) ?? windows[0]!;
  const names = windows.map(item => upstreamMetricDisplayName(item.display, t));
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

const dateTime = (ms: number) => {
  const date = new Date(ms);
  return <span className="inline-block">{numericDate(date, true)} {numericTime(date)}</span>;
};

function CycleNavigator({ upstreamId, loadedAt, range, window, finish }: PickerProps & { window: ResetWindow }) {
  const { t } = useTranslation();
  const [cursor, setCursor] = useState(() => isResetRange(range) && range.end !== null
    && upstreamMetricIdentityKey(range.metric) === window.key ? range.start : undefined);
  const [page, setPage] = useState<Awaited<ReturnType<typeof loadResetPage>>>();
  useEffect(() => {
    const controller = new AbortController();
    void loadResetPage(upstreamId, window, loadedAt, cursor, controller.signal).then(result => {
      if (!controller.signal.aborted) setPage(result);
    });
    return () => controller.abort();
  }, [cursor, loadedAt, upstreamId, window]);
  if (!page) return <Spinner size="small" label={t('common.loading')} />;
  if (page.error) return <>
    <Text role="alert">{page.error.message}</Text>
    <Button onClick={() => finish()}>{t('ui.cancel')}</Button>
  </>;
  const { starts, index, older, newer } = page.data;
  const start = starts[index];
  const end = starts[index - 1] ?? null;
  const move = (next: number) => {
    if ((older && next === starts.length - 1) || (newer && next === 0)) {
      setPage(undefined);
      setCursor(starts[next]);
    } else setPage({ data: { ...page.data, index: next } });
  };
  return <>
    {start === undefined ? <Text>{t('monitoring.controls.cycle.empty')}</Text>
      : <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2">
          <TooltipIconButton disabledFocusable={index === starts.length - 1} icon={<ChevronLeftRegular />}
            label={t('monitoring.controls.cycle.older')} onClick={() => move(index + 1)} />
          <div className={TIGHT_STACK_CLASS} role="status">
            <Text align="center" weight="semibold">{newer ? t('monitoring.controls.cycle.history') : index === 0 ? t('monitoring.controls.cycle.current')
              : index === 1 ? t('monitoring.controls.cycle.previous') : t('monitoring.controls.cycle.ago', { count: index })}</Text>
            <Text align="center" size={200}>{dateTime(start)} – {dateTime(end ?? loadedAt)}</Text>
          </div>
          <TooltipIconButton disabledFocusable={index === 0} icon={<ChevronRightRegular />}
            label={t('monitoring.controls.cycle.newer')} onClick={() => move(index - 1)} />
        </div>}
    <div className="flex justify-end gap-2">
      <Button onClick={() => finish()}>{t('ui.cancel')}</Button>
      <Button appearance="primary" disabled={start === undefined} onClick={() => {
        if (start !== undefined) finish({ kind: 'reset-cycle', upstreamId, metric: window.identity, rule: window.rule, start, end });
      }}>{t('monitoring.controls.cycle.apply')}</Button>
    </div>
  </>;
}
