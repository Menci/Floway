import { ArrowDownloadRegular, EyeOffRegular, EyeRegular, FlashRegular, InfoRegular, TimerRegular, WarningRegular } from '@fluentui/react-icons';
import { lazy, Suspense, useEffect, useMemo, useState } from 'react';

import { useTranslation } from '../../i18n/translation';
import { localizedUpstreamKindLabel, useUpstreamWebRegistration } from '../../upstreams';
import { EventList } from './events';
import { triggerBlobDownload } from './export';
import { errorLabel, requestSeverity } from './format';
import { isSensitiveHeader, REDACTED_HEADER_VALUE, redactHeaderPairs, redactHeaderValue } from './header-redact';
import type { LoadedRecordDetail, RecordDetailViewClient } from './record-detail-client';
import {
  defaultExchangeIndexOf,
  recordViewCacheKey,
  type RecordDetailSource,
  type RecordDetailSummary,
  type RecordDetailView,
  type RenderedEventsResult,
  type RenderedViewResult,
} from './record-detail-engine';
import { useLocale } from '@floway-dev/web-i18n';
import { formatDuration } from '@floway-dev/web-lib';
import { DialogShell, EmptyStateLine, Dropdown, HttpMethodBadge, HttpStatusBadge, TIGHT_STACK_CLASS, TWO_COLUMN_FORM_CLASS, OutcomeMessageBar, PANEL_BAND_CLASS, TooltipIconButton, copyOutcomeIcon, useCopyLabel, useCopyToClipboard } from '@floway-dev/web-ui';
import {
  Button,
  DialogActions,
  DialogTitle,
  Option,
  Spinner,
  Text,
  Tooltip,
} from '@floway-dev/web-winui';

const BodyEditor = lazy(() => import('@floway-dev/web-ui/body-editor'));

const EMPTY_RENDERED_VIEW: RenderedViewResult = { text: '', isJson: false, decodeError: null };

function CopyButton({ text }: { text: string }) {
  const { t } = useTranslation();
  const { copy, outcomeFor } = useCopyToClipboard();
  const copyLabel = useCopyLabel();
  return <TooltipIconButton icon={copyOutcomeIcon(outcomeFor())} label={copyLabel(outcomeFor(), t('ui.copy.action'))} onClick={() => copy(text)} />;
}

function HeaderTable({ headers, revealable }: { headers: Array<[string, string]>; revealable: boolean }) {
  const { t } = useTranslation();
  const [revealed, setRevealed] = useState<Set<number>>(new Set());
  // At a phone's width the name stands over its value: a third of the row
  // cuts names and values alike into a few characters per line.
  return <table className="w-full table-fixed font-mono text-left max-[680px]:block"><colgroup><col className="w-1/3" /><col className="w-2/3" /></colgroup><tbody className="max-[680px]:block">
    {headers.map(([name, value], index) => <tr className="max-[680px]:block max-[680px]:py-2" key={index}>
      <th className="align-top py-2 pr-2 font-normal text-fui-fg3 break-words max-[680px]:block max-[680px]:p-0">{name}</th>
      <td className="py-2 pl-2 break-all max-[680px]:block max-[680px]:p-0">
        {isSensitiveHeader(name) && !revealed.has(index) ? value === REDACTED_HEADER_VALUE ? value : redactHeaderValue(value) : value}
        {isSensitiveHeader(name) && value !== REDACTED_HEADER_VALUE && revealable && <TooltipIconButton
          icon={revealed.has(index) ? <EyeOffRegular /> : <EyeRegular />}
          label={revealed.has(index) ? t('requests.hideValue') : t('requests.revealValue')}
          onClick={() => setRevealed(current => { const next = new Set(current); if (next.has(index)) next.delete(index); else next.add(index); return next; })}
        />}
      </td>
    </tr>)}
  </tbody></table>;
}

export function RequestDetailPanel({ detail, recordId, retainLastRecord }: {
  detail: LoadedRecordDetail;
  recordId: string | null;
  retainLastRecord: boolean;
}) {
  const [shown, setShown] = useState({ detail, recordId });
  const incoming = retainLastRecord && recordId === null ? shown : { detail, recordId };
  if (
    shown.detail.summary !== incoming.detail.summary
    || shown.detail.recordError !== incoming.detail.recordError
    || shown.recordId !== incoming.recordId
  ) {
    setShown(incoming);
  }
  const { t } = useTranslation();
  if (!shown.recordId) return <EmptyStateLine className="p-4">{t('requests.selectPrompt')}</EmptyStateLine>;
  if (shown.detail.recordError) return <OutcomeMessageBar className="!m-4">{shown.detail.recordError}</OutcomeMessageBar>;
  if (!shown.detail.summary || !shown.detail.client || !shown.detail.initialView) return null;
  return <RecordDetail
    client={shown.detail.client}
    initialView={shown.detail.initialView}
    summary={shown.detail.summary}
  />;
}

interface RecordCacheState {
  readonly recordId: string;
  readonly views: Map<string, RenderedViewResult>;
  readonly events: Map<string, RenderedEventsResult>;
}

const seedRecordCache = (summary: RecordDetailSummary, initialView: RenderedViewResult): RecordCacheState => {
  const defaultIndex = defaultExchangeIndexOf(summary);
  const views = new Map<string, RenderedViewResult>([
    [recordViewCacheKey('response', defaultIndex, 'collected'), initialView],
  ]);
  return { recordId: summary.meta.id, views, events: new Map() };
};

function RecordDetail({ client, initialView, summary }: {
  client: RecordDetailViewClient;
  initialView: RenderedViewResult;
  summary: RecordDetailSummary;
}) {
  const { t } = useTranslation();
  const locale = useLocale();
  const upstreamRegistration = useUpstreamWebRegistration(summary.meta.upstream?.kind ?? null);
  const exchanges = summary.exchanges;
  const defaultIndex = defaultExchangeIndexOf(summary);
  // Keep RecordDetail mounted across record switches so BodyEditor reuses its
  // Monaco instance; reset per-record view state synchronously on id change.
  const [prevRecordId, setPrevRecordId] = useState(summary.meta.id);
  const [source, setSource] = useState<RecordDetailSource>('response');
  const [view, setView] = useState<RecordDetailView>('collected');
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [index, setIndex] = useState(defaultIndex);
  const [cache, setCache] = useState<RecordCacheState>(() => seedRecordCache(summary, initialView));
  if (prevRecordId !== summary.meta.id) {
    setPrevRecordId(summary.meta.id);
    setSource('response');
    setView('collected');
    setDetailsOpen(false);
    setIndex(defaultIndex);
    setCache(seedRecordCache(summary, initialView));
  }

  const upstream = source === 'upstreamRequest' || source === 'upstreamResponse';
  const request = source === 'request' || source === 'upstreamRequest';
  const exchange = upstream ? exchanges[index] : undefined;
  const isLastUpstreamExchange = !exchange || index === exchanges.length - 1;
  const headers = useMemo(
    () => upstream
      ? (request ? exchange?.requestHeaders : exchange?.responseHeaders ?? (summary.hasLegacyUpstream ? summary.legacyUpstreamHeaders : undefined)) ?? []
      : request
        ? summary.requestHeaders
        : summary.responseHeaders,
    [exchange, request, summary, upstream],
  );
  const status = upstream
    ? exchange?.responseStatus ?? (summary.hasLegacyUpstream ? summary.legacyUpstreamStatus : null)
    : summary.responseStatus;
  const endpoint = upstream ? exchange?.requestUrl : summary.requestPath;
  const method = upstream ? exchange?.requestMethod : summary.requestMethod;
  const hasRaw = request
    ? false
    : upstream
      ? (exchange?.hasRawResponse ?? false)
      : summary.hasRawResponse;
  const rawComplete = request
    ? true
    : upstream
      ? (exchange?.responseComplete ?? true)
      : summary.rawResponseComplete;
  const rawError = request
    ? null
    : upstream
      ? (exchange?.responseError ?? null)
      : summary.rawResponseError;
  const rawEncoding = request
    ? null
    : upstream
      ? (exchange?.rawResponseEncoding ?? null)
      : summary.rawResponseEncoding;
  const bodyType = upstream
    ? request
      ? (exchange ? 'bytes' : 'none')
      : isLastUpstreamExchange && summary.hasLegacyUpstream
        ? summary.legacyUpstreamBodyType!
        : hasRaw
          ? 'bytes'
          : 'none'
    : request
      ? 'bytes'
      : summary.responseBodyType;
  const streamEventCount = bodyType === 'stream'
    ? (upstream ? summary.legacyUpstreamStreamEventCount : summary.responseStreamEventCount)
    : 0;
  const collectedError = request
    ? null
    : upstream
      ? (isLastUpstreamExchange ? summary.upstreamCollectedError : null)
      : summary.collectedError;
  const collectedTruncated = request
    ? false
    : upstream
      ? (isLastUpstreamExchange ? summary.upstreamCollectedTruncated : false)
      : summary.collectedTruncated;

  const currentViewKey = recordViewCacheKey(source, index, view);
  const currentEventsKey = `${source}:${index}`;

  const cachedView = cache.recordId === summary.meta.id ? cache.views.get(currentViewKey) : undefined;
  const syncView = view !== 'events' && cachedView === undefined && client.renderViewSync !== undefined
    ? client.renderViewSync(source, index, view)
    : undefined;
  const resolvedView = cachedView ?? syncView;
  const viewLoading = view !== 'events' && resolvedView === undefined;
  const displayed = resolvedView ?? EMPTY_RENDERED_VIEW;

  const cachedEvents = cache.recordId === summary.meta.id ? cache.events.get(currentEventsKey) : undefined;
  const syncEvents = view === 'events' && bodyType === 'stream' && cachedEvents === undefined && client.renderEventsSync !== undefined
    ? client.renderEventsSync(source, index)
    : undefined;
  const resolvedEvents = cachedEvents ?? syncEvents;

  useEffect(() => {
    if (view === 'events' || resolvedView !== undefined) return;
    let cancelled = false;
    const targetRecordId = summary.meta.id;
    void client.renderView(source, index, view).then(result => {
      if (cancelled) return;
      setCache(current => {
        if (current.recordId !== targetRecordId) return current;
        const nextViews = new Map(current.views);
        nextViews.set(currentViewKey, result);
        return { ...current, views: nextViews };
      });
    });
    return () => { cancelled = true; };
  }, [client, currentViewKey, index, resolvedView, source, summary.meta.id, view]);

  useEffect(() => {
    if (view !== 'events' || bodyType !== 'stream' || resolvedEvents !== undefined) return;
    let cancelled = false;
    const targetRecordId = summary.meta.id;
    void client.renderEvents(source, index).then(result => {
      if (cancelled) return;
      setCache(current => {
        if (current.recordId !== targetRecordId) return current;
        const nextEvents = new Map(current.events);
        nextEvents.set(currentEventsKey, result);
        return { ...current, events: nextEvents };
      });
    });
    return () => { cancelled = true; };
  }, [bodyType, client, currentEventsKey, index, resolvedEvents, source, summary.meta.id, view]);

  const diagnostics = [...new Set([
    errorLabel(summary.meta.error, t),
    summary.meta.clientDisconnected ? t('requests.clientDisconnected') : null,
    exchange?.error,
    rawError,
    collectedError,
    hasRaw && !rawComplete ? t('requests.partialCapture') : null,
    collectedTruncated && !collectedError ? t('requests.truncatedStream') : null,
    displayed.decodeError ? t('requests.decodeError', { error: displayed.decodeError }) : null,
  ].filter((value): value is string => Boolean(value)))];

  const labels: Record<RecordDetailSource, string> = {
    request: t('requests.clientRequest'),
    upstreamRequest: t('requests.upstreamRequest'),
    upstreamResponse: t('requests.upstreamResponse'),
    response: t('requests.clientResponse'),
  };
  const viewLabels: Record<RecordDetailView, string> = {
    collected: t(bodyType === 'stream' ? 'requests.collected' : 'requests.formattedBody'),
    events: t('requests.events', { count: streamEventCount }),
    raw: rawEncoding === 'base64' ? t('requests.base64') : t('requests.raw'),
  };
  const chooseSource = (value: string | undefined) => {
    if (value === undefined) return;
    setSource(value as RecordDetailSource);
    setView('collected');
  };
  const handleExport = () => {
    void client.exportRecord().then(({ bytes, filename }) => {
      triggerBlobDownload(new Blob([bytes], { type: 'application/json' }), filename);
    });
  };
  const toolbar = <div className="flex items-center gap-2 min-w-0">
    {upstream && exchanges.length > 1 && <Dropdown size="small" aria-label={t('requests.upstreamCall')} selectedOptions={[String(index)]} value={`${index + 1} / ${exchanges.length}`} onOptionSelect={(_, data) => { setIndex(Number(data.optionValue)); setView('collected'); }}>
      {exchanges.map((item, i) => <Option key={i} value={String(i)} text={String(i + 1)}>{t('requests.callOption', { number: String(i + 1), count: String(exchanges.length), method: item.requestMethod, status: item.responseStatus === null ? '—' : String(item.responseStatus) })}</Option>)}
    </Dropdown>}
    {(bodyType === 'stream' || hasRaw) ? <Dropdown size="small" aria-label={t('requests.streamView')} selectedOptions={[view]} value={viewLabels[view]} onOptionSelect={(_, data) => { if (data.optionValue) setView(data.optionValue as RecordDetailView); }}>
      <Option value="collected">{viewLabels.collected}</Option>
      {bodyType === 'stream' && <Option value="events">{viewLabels.events}</Option>}
      {hasRaw && <Option value="raw">{viewLabels.raw}</Option>}
    </Dropdown> : <Text size={200} className="text-fui-fg3">{t(request ? 'requests.requestBody' : 'requests.responseBody')}</Text>}
  </div>;
  return <div className="h-full min-h-0 flex flex-col">
    {/* Wraps instead of squeezing: the source picker asks for its label's room
        before the badges and readings beside it are laid out, and whatever no
        longer fits moves to a second line. */}
    <div className={`${PANEL_BAND_CLASS} flex flex-wrap items-center gap-2 min-w-0 shrink-0 border-b border-[var(--winui-divider-stroke-default)]`}>
      <Dropdown size="small" className="grow basis-40" aria-label={t('requests.detailTitle')} selectedOptions={[source]} value={labels[source]} onOptionSelect={(_, data) => chooseSource(data.optionValue)}>
        {Object.entries(labels).map(([value, label]) => <Option key={value} value={value}>{label}</Option>)}
      </Dropdown>
      <HttpStatusBadge severity={requestSeverity(status, summary.meta.error, upstream ? false : summary.meta.clientDisconnected)}>{status ?? t('requests.noStatus')}</HttpStatusBadge>
      <Tooltip content={t('requests.duration', { value: formatDuration(summary.meta.durationMs, locale) })} relationship="description">
        <span className="inline-flex items-center gap-1 shrink-0 text-fui-fg3">
          <TimerRegular aria-hidden="true" className="block flex-none" fontSize={16} /> <Text size={200} className="tabular-nums">{formatDuration(summary.meta.durationMs, locale)}</Text>
        </span>
      </Tooltip>
      {summary.meta.ttftMs != null && (
        <Tooltip content={t('requests.ttft', { value: formatDuration(summary.meta.ttftMs, locale) })} relationship="description">
          <span className="inline-flex items-center gap-1 shrink-0 text-fui-fg3">
            <FlashRegular aria-hidden="true" className="block flex-none" fontSize={16} /> <Text size={200} className="tabular-nums">{formatDuration(summary.meta.ttftMs, locale)}</Text>
          </span>
        </Tooltip>
      )}
      <Button size="small" appearance="subtle" icon={diagnostics.length ? <WarningRegular /> : <InfoRegular />} onClick={() => setDetailsOpen(true)}>
        {diagnostics.length ? t('requests.diagnostics', { count: String(diagnostics.length) }) : t('requests.metadata')}
      </Button>
      <TooltipIconButton icon={<ArrowDownloadRegular />} label={t('requests.exportRecord')} onClick={handleExport} />
    </div>
    <div className="flex-1 min-h-0">
      {view === 'events' && bodyType === 'stream'
        ? resolvedEvents !== undefined
          ? <EventList key={`${summary.meta.id}-${source}-${index}`} preRendered={resolvedEvents} toolbarStart={toolbar} />
          : <div className="h-full flex items-center justify-center"><Spinner /></div>
        : <Suspense fallback={<Spinner />}><BodyEditor
            text={displayed.text}
            json={displayed.isJson}
            label={labels[source]}
            loading={viewLoading}
            emptyText={upstream && !exchange && !summary.hasLegacyUpstream ? t('requests.noUpstreamCapture') : t('requests.emptyBody')}
            toolbarStart={toolbar}
          /></Suspense>}
    </div>
    <DialogShell width="editor" open={detailsOpen} onOpenChange={(_, data) => setDetailsOpen(data.open)} title={<DialogTitle>{labels[source]}</DialogTitle>} actions={<DialogActions><Button onClick={() => setDetailsOpen(false)}>{t('ui.dismiss')}</Button></DialogActions>}>
      <div className="flex items-center gap-2"><HttpMethodBadge method={method ?? summary.requestMethod} /><Text className="font-mono break-all">{endpoint ?? summary.requestPath}</Text><CopyButton text={endpoint ?? summary.requestPath} /></div>
      {diagnostics.map((message, i) => <OutcomeMessageBar key={i} intent="warning">{message}</OutcomeMessageBar>)}
      {summary.meta.upstream && (
        <dl className={`m-0 ${TWO_COLUMN_FORM_CLASS} gap-x-6 gap-y-2`}>
          <div className={`${TIGHT_STACK_CLASS} content-start min-w-0`}>
            <dt><Text size={200} className="text-fui-fg3">{t('requests.upstreamKind')}</Text></dt>
            <dd className="m-0 min-h-6 flex items-center">
              <Text size={300}>
                {localizedUpstreamKindLabel(summary.meta.upstream.kind, t, upstreamRegistration)}
              </Text>
            </dd>
          </div>
          <div className={`${TIGHT_STACK_CLASS} content-start min-w-0`}>
            <dt><Text size={200} className="text-fui-fg3">{t('requests.upstreamId')}</Text></dt>
            <dd className="m-0 min-h-6 flex items-center gap-1 min-w-0">
              <Text size={300} className="font-mono break-all">{summary.meta.upstream.id}</Text>
              <CopyButton text={summary.meta.upstream.id} />
            </dd>
          </div>
        </dl>
      )}
      {upstream && !exchange && !summary.hasLegacyUpstream && <EmptyStateLine>{t('requests.noUpstreamCapture')}</EmptyStateLine>}
      <div className="flex items-center justify-between gap-2"><Text weight="semibold">{t('requests.headers', { count: String(headers.length) })}</Text><CopyButton text={redactHeaderPairs(headers).map(([name, value]) => `${name}: ${value}`).join('\n')} /></div>
      <HeaderTable key={`${summary.meta.id}-${source}-${index}`} headers={headers} revealable={!upstream} />
    </DialogShell>
  </div>;
}
