import { ArrowDownloadRegular, EyeOffRegular, EyeRegular, FlashRegular, InfoRegular, TimerRegular, WarningRegular } from '@fluentui/react-icons';
import { useState } from 'react';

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
  Text,
  Tooltip,
} from '@floway-dev/web-winui';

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
  if (!shown.detail.editor || !shown.detail.summary || !shown.detail.client || !shown.detail.initialView) return null;
  return <RecordDetail
    editor={shown.detail.editor}
    client={shown.detail.client}
    initialView={shown.detail.initialView}
    summary={shown.detail.summary}
  />;
}

type RenderedDetail = RenderedViewResult | RenderedEventsResult;

interface Selection {
  source: RecordDetailSource;
  index: number;
  view: RecordDetailView;
  rendered: RenderedDetail;
  pending?: Promise<RenderedDetail>;
  failure?: unknown;
  cache: Map<string, RenderedDetail>;
  recordId: string;
}

const initialSelection = (summary: RecordDetailSummary, rendered: RenderedViewResult): Selection => {
  const index = defaultExchangeIndexOf(summary);
  return {
    recordId: summary.meta.id,
    source: 'response',
    index,
    view: 'collected',
    rendered,
    cache: new Map([[recordViewCacheKey('response', index, 'collected'), rendered]]),
  };
};

function RecordDetail({ editor: BodyEditor, client, initialView, summary }: {
  editor: NonNullable<LoadedRecordDetail['editor']>;
  client: RecordDetailViewClient;
  initialView: RenderedViewResult;
  summary: RecordDetailSummary;
}) {
  const { t } = useTranslation();
  const locale = useLocale();
  const upstreamRegistration = useUpstreamWebRegistration(summary.meta.upstream?.kind ?? null);
  const exchanges = summary.exchanges;
  // Keep Monaco mounted when changing records, but never carry cached bodies across them.
  const [selection, setSelection] = useState(() => initialSelection(summary, initialView));
  const [detailsOpen, setDetailsOpen] = useState(false);
  if (selection.recordId !== summary.meta.id) {
    setSelection(initialSelection(summary, initialView));
    setDetailsOpen(false);
  }

  if ('failure' in selection && selection.recordId === summary.meta.id) throw selection.failure;
  const { source, view, index, cache, rendered } = selection;
  const select = (source: RecordDetailSource, index: number, view: RecordDetailView) => {
    const key = recordViewCacheKey(source, index, view);
    const result = cache.get(key) ?? (view === 'events'
      ? client.renderEvents(source, index)
      : client.renderView(source, index, view));
    const show = (rendered: RenderedDetail): Selection => ({
      source, index, view, rendered, cache, recordId: summary.meta.id,
    });
    if (!(result instanceof Promise)) {
      setSelection(show(result));
      return;
    }
    // Keep labels and body together until the worker has formatted the new view.
    setSelection({ ...selection, pending: result });
    void result.then(
      value => {
        cache.set(key, value);
        setSelection(current => current.pending === result ? show(value) : current);
      },
      (failure: unknown) => setSelection(current => current.pending === result ? { ...current, failure } : current),
    );
  };

  const upstream = source === 'upstreamRequest' || source === 'upstreamResponse';
  const request = source === 'request' || source === 'upstreamRequest';
  const exchange = upstream ? exchanges[index] ?? summary.upstream : undefined;
  const noCapture = upstream && !exchange;
  const { method, endpoint, requestHeaders, responseHeaders, response } = exchange ?? summary;
  const status = upstream ? exchange?.status ?? null : summary.status;
  const headers = noCapture ? [] : request ? requestHeaders : responseHeaders;
  const bodyType = request ? 'bytes' : noCapture ? 'none' : response.bodyType;
  const raw = request || noCapture ? undefined : response.raw;
  const collectedError = !request && !noCapture && response.collectedError;
  const collectedTruncated = !request && !noCapture && response.truncated;

  const displayed = 'text' in rendered ? rendered : EMPTY_RENDERED_VIEW;

  const diagnostics = [...new Set([
    errorLabel(summary.meta.error, t),
    summary.meta.clientDisconnected ? t('requests.clientDisconnected') : null,
    exchange?.error,
    raw?.error,
    collectedError,
    raw && !raw.complete ? t('requests.partialCapture') : null,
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
    events: t('requests.events', { count: response.streamEventCount }),
    raw: raw?.encoding === 'base64' ? t('requests.base64') : t('requests.raw'),
  };
  const chooseSource = (value: string | undefined) => {
    if (value === undefined) return;
    select(value as RecordDetailSource, index, 'collected');
  };
  const handleExport = () => {
    void client.exportRecord().then(({ bytes, filename }) => {
      triggerBlobDownload(new Blob([bytes], { type: 'application/json' }), filename);
    });
  };
  const toolbar = <div className="flex items-center gap-2 min-w-0">
    {upstream && exchanges.length > 1 && <Dropdown size="small" aria-label={t('requests.upstreamCall')} selectedOptions={[String(index)]} value={`${index + 1} / ${exchanges.length}`} onOptionSelect={(_, data) => { select(source, Number(data.optionValue), 'collected'); }}>
      {exchanges.map((item, i) => <Option key={i} value={String(i)} text={String(i + 1)}>{t('requests.callOption', { number: String(i + 1), count: String(exchanges.length), method: item.method, status: item.responseStatus === null ? '—' : String(item.responseStatus) })}</Option>)}
    </Dropdown>}
    {(bodyType === 'stream' || raw) ? <Dropdown size="small" aria-label={t('requests.streamView')} selectedOptions={[view]} value={viewLabels[view]} onOptionSelect={(_, data) => { if (data.optionValue) select(source, index, data.optionValue as RecordDetailView); }}>
      <Option value="collected">{viewLabels.collected}</Option>
      {bodyType === 'stream' && <Option value="events">{viewLabels.events}</Option>}
      {raw && <Option value="raw">{viewLabels.raw}</Option>}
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
      {'events' in rendered
        ? <EventList key={`${summary.meta.id}-${source}-${index}`} preRendered={rendered} toolbarStart={toolbar} />
        : <BodyEditor
            text={displayed.text}
            json={displayed.isJson}
            label={labels[source]}
            loading={selection.pending !== undefined}
            emptyText={noCapture ? t('requests.noUpstreamCapture') : t('requests.emptyBody')}
            toolbarStart={toolbar}
          />}
    </div>
    <DialogShell width="editor" open={detailsOpen} onOpenChange={(_, data) => setDetailsOpen(data.open)} title={<DialogTitle>{labels[source]}</DialogTitle>} actions={<DialogActions><Button onClick={() => setDetailsOpen(false)}>{t('ui.dismiss')}</Button></DialogActions>}>
      <div className="flex items-center gap-2"><HttpMethodBadge method={method} /><Text className="font-mono break-all">{endpoint}</Text><CopyButton text={endpoint} /></div>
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
      {noCapture && <EmptyStateLine>{t('requests.noUpstreamCapture')}</EmptyStateLine>}
      <div className="flex items-center justify-between gap-2"><Text weight="semibold">{t('requests.headers', { count: String(headers.length) })}</Text><CopyButton text={redactHeaderPairs(headers).map(([name, value]) => `${name}: ${value}`).join('\n')} /></div>
      <HeaderTable key={`${summary.meta.id}-${source}-${index}`} headers={headers} revealable={!upstream} />
    </DialogShell>
  </div>;
}
