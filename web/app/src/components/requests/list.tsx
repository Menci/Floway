import {
  ArrowDownloadRegular,
  ArrowUploadRegular,
  CheckmarkCircleRegular,
  DismissCircleRegular,
  FilterRegular,
  FlashRegular,
  TimerRegular,
} from '@fluentui/react-icons';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent } from 'react';
import { List } from 'react-window';
import type { ListImperativeAPI, RowComponentProps } from 'react-window';

import type { ApiKey } from '../../api/types';
import { useTranslation } from '../../i18n/translation';
import { UpstreamBadge } from '../upstreams/upstream-kind-badge';
import { BatchExport } from './batch-export';
import { RequestFilters } from './filters';
import { errorLabel, requestSeverity, totalTokens } from './format';
import { sortApiKeysByName, type DumpMetadata } from '@floway-dev/gateway-contracts';
import { useLocale } from '@floway-dev/web-i18n';
import { formatDuration, formatBytes, formatCompactCount, dateTime, relativeTime, shortDate, NO_READING, useMediaQuery, useNow } from '@floway-dev/web-lib';
import {
  EmptyState,
  Checkbox,
  Dropdown,
  OutcomeMessageBar,
  PANEL_INSET_CLASS,
  useRouteAddress,
  TruncationTooltip,
} from '@floway-dev/web-ui';
import { useScrollAreaHost } from '@floway-dev/web-ui/scroll-area';
import {
  Option,
  Text,
  ToggleButton,
  Tooltip,
  makeStyles,
  mergeClasses,
} from '@floway-dev/web-winui';

const ROW_HEIGHT = 84;
const LIST_STYLE: CSSProperties = { height: '100%', overflowX: 'hidden' };
// A phone's width, where the page inset steps down in ../../global.css: the
// toolbar folds behind a toggle and each row keeps only what fits one line.
const COMPACT_QUERY = '(max-width: 680px)';

const useStyles = makeStyles({
  keySelector: {
    // Heads a card, so it takes the subtle ramp instead of a ComboBox's control
    // fills -- pressed being the state a ComboBox holds while expanded.
    // ../../winui/controls/select.css.ts
    // https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/CommonStyles/Common_themeresources_any.xaml#L230-L231
    // https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/CommonStyles/Common_themeresources_any.xaml#L26-L27
    // https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/ComboBox/ComboBox_themeresources.xaml#L34
    '--floway-select-fill': 'transparent',
    '--floway-select-fill-hover': 'var(--colorSubtleBackgroundHover)',
    '--floway-select-fill-pressed': 'var(--colorSubtleBackgroundPressed)',
    // The three other edges are gone, so the one that remains is not a
    // ComboBox's outline any more -- it is the seam between a fixed band and the
    // list scrolling below it, which is the divider the rows below read.
    '--floway-select-border-width': '0 0 1px',
    '--floway-select-stroke': 'var(--winui-divider-stroke-default)',
    '--floway-select-radius': 'var(--winui-overlay-corner-radius) var(--winui-overlay-corner-radius) 0 0',
    // The field sits flush against the card's clip, so the focus composite is
    // turned inward rather than opening a gutter that would put a band of card
    // fill above the field.
    '--floway-select-focus-shadow': 'inset 0 0 0 4px var(--winui-control-fill-default)',
    '--floway-select-focus-offset': '-2px',
    width: '100%',
    '&:has(.fui-Dropdown__button[aria-expanded="true"])': {
      '--floway-select-fill': 'var(--colorSubtleBackgroundPressed)',
      '--floway-select-fill-hover': 'var(--colorSubtleBackgroundPressed)',
    },
    '& .fui-Dropdown__button': {
      paddingInlineStart: 'var(--floway-panel-inset)',
      paddingBlock: 'var(--spacingVerticalM)',
    },
  },
  toolbar: {
    flexShrink: 0,
    paddingBottom: 'var(--spacingVerticalS)',
    // The fixed band and scrolling rows meet at WinUI's divider brush.
    // https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/CommonStyles/Common_themeresources_any.xaml#L250
    borderBottom: '1px solid var(--winui-divider-stroke-default)',
  },
  list: { outlineStyle: 'none' },
  selectionRow: {
    backgroundColor: 'transparent',
    display: 'flex',
    paddingInline: 'var(--floway-panel-inset)',
    // A divider rather than a card stroke, shared by the selection cell and content.
    // https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/CommonStyles/Common_themeresources_any.xaml#L46
    // https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/CommonStyles/Common_themeresources_any.xaml#L250
    borderBottom: '1px solid var(--winui-divider-stroke-default)',
    // The full row owns the fill; the content link and selection cell share it.
    // ../../winui/controls/list.css.ts
    ':hover': { backgroundColor: 'var(--winui-subtle-fill-secondary)' },
    ':active': { backgroundColor: 'var(--winui-subtle-fill-tertiary)' },
    // https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/CommonStyles/ListViewItem_themeresources.xaml#L83-L90
    '@media (forced-colors: active)': {
      ':hover': { backgroundColor: 'Highlight', color: 'HighlightText' },
      ':active': { backgroundColor: 'Highlight', color: 'HighlightText' },
      ':hover *': { color: 'HighlightText' },
      ':active *': { color: 'HighlightText' },
    },
  },
  row: {
    backgroundColor: 'transparent',
    // The row addresses the record it opens, and an anchor would otherwise take
    // the user-agent link colour and underline.
    color: 'inherit',
    textDecorationLine: 'none',
    cursor: 'pointer',
    display: 'grid',
    gridTemplateRows: 'repeat(3, minmax(0, 1fr))',
    outlineStyle: 'none',
    padding: '6px 0 6px var(--spacingHorizontalL)',
    position: 'relative',
    flex: 1,
    minWidth: 0,
    // Two concentric strokes held a pixel clear of the row's edge, keeping the
    // ring off the divider shared with the row above. The inner stroke's
    // pseudo-element resolves against the relatively positioned content link.
    // https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/CommonStyles/ListViewItem_themeresources.xaml#L29-L30
    // https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/CommonStyles/ListViewItem_themeresources.xaml#L181-L182
    // https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/CommonStyles/ListViewItem_themeresources.xaml#L248
    // https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/CommonStyles/ListViewItem_themeresources.xaml#L250
    // https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/CommonStyles/ListViewItem_themeresources.xaml#L252
    ':focus-visible': {
      outlineWidth: '2px',
      outlineStyle: 'solid',
      outlineColor: 'var(--winui-focus-stroke-outer)',
      outlineOffset: '-3px',
    },
    ':focus-visible::after': {
      content: '""',
      position: 'absolute',
      inset: '3px',
      boxShadow: 'inset 0 0 0 1px var(--winui-focus-stroke-inner)',
      pointerEvents: 'none',
    },
  },
  // Restated per state because the row's hover rule is a pseudo-class and would
  // otherwise outrank a bare declaration here, washing out a selected row under
  // the pointer. This class must stay last at the mergeClasses call site.
  selected: {
    backgroundColor: 'var(--colorBrandBackgroundInvertedHover)',
    ':hover': { backgroundColor: 'var(--colorBrandBackgroundInvertedHover)' },
    ':active': { backgroundColor: 'var(--colorBrandBackgroundInvertedHover)' },
    '@media (prefers-color-scheme: dark)': {
      backgroundColor: 'var(--colorBrandBackground2)',
      ':hover': { backgroundColor: 'var(--colorBrandBackground2)' },
      ':active': { backgroundColor: 'var(--colorBrandBackground2)' },
    },
    // A forced palette would repaint the tint as the page background, so the
    // selection is handed over as the keywords WinUI names for a selected row.
    // https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/CommonStyles/ListViewItem_themeresources.xaml#L85-L87
    // https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/CommonStyles/ListViewItem_themeresources.xaml#L91-L93
    '@media (forced-colors: active)': {
      backgroundColor: 'Highlight',
      color: 'HighlightText',
      '& *': { color: 'HighlightText' },
    },
  },
  // WinUI's SystemFillColorCritical, Success and Caution, each tuned per theme
  // dictionary, so none of the three is restated for dark.
  // https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/CommonStyles/Common_themeresources_any.xaml#L280-L282
  // https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/CommonStyles/Common_themeresources_any.xaml#L76-L78
  error: { color: 'var(--winui-system-fill-critical)' },
  success: { color: 'var(--winui-system-fill-success)' },
  warning: { color: 'var(--winui-system-fill-caution)' },
});

interface RequestListProps {
  q?: string | undefined;
  failures?: boolean | undefined;
  onFilterChange?: ((q: string, failures: boolean) => void) | undefined;
  /** Where the record a row opens is read, so the row can be opened in a second tab. */
  addressOfRecord: (recordId: string) => string;
  apiKeys: ApiKey[];
  selectedKeyId: string;
  onKeyChange: (keyId: string) => void;
  records: DumpMetadata[];
  selectedRecordId: string | null;
  onRecordChange: (recordId: string) => void;
  hasOlder: boolean;
  error: string | null;
  onDismissError: () => void;
  onLoadOlder: () => void;
}

interface RowProps {
  /** Folded to a phone's width; see COMPACT_QUERY. */
  compact: boolean;
  /** Whether the export checkbox leads the row. */
  exportable: boolean;
  exportIds: Set<string>;
  onToggleExport: (id: string) => void;
  addressOfRecord: (recordId: string) => string;
  now: number;
  onSelect: (recordId: string) => void;
  records: DumpMetadata[];
  selectedId: string | null;
  selectByIndex: (index: number) => void;
}

interface RequestRowContentProps {
  addressOfRecord: (recordId: string) => string;
  compact: boolean;
  exportChecked: boolean;
  exportable: boolean;
  focusable: boolean;
  index: number;
  isLast: boolean;
  now: number;
  onSelect: (recordId: string) => void;
  onToggleExport: (id: string) => void;
  record: DumpMetadata;
  selectByIndex: (index: number) => void;
  selected: boolean;
  style: CSSProperties;
}

const sameStyle = (left: CSSProperties, right: CSSProperties): boolean => {
  if (left === right) return true;
  const leftKeys = Object.keys(left) as Array<keyof CSSProperties>;
  const rightKeys = Object.keys(right) as Array<keyof CSSProperties>;
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every(key => left[key] === right[key]);
};

const areRowContentPropsEqual = (prev: RequestRowContentProps, next: RequestRowContentProps): boolean =>
  prev.compact === next.compact
  && prev.exportable === next.exportable
  && prev.exportChecked === next.exportChecked
  && prev.focusable === next.focusable
  && prev.isLast === next.isLast
  && prev.selected === next.selected
  && prev.index === next.index
  && prev.now === next.now
  && prev.record === next.record
  && prev.addressOfRecord === next.addressOfRecord
  && prev.onSelect === next.onSelect
  && prev.onToggleExport === next.onToggleExport
  && prev.selectByIndex === next.selectByIndex
  && sameStyle(prev.style, next.style);

function RequestRow({
  addressOfRecord,
  compact,
  exportIds,
  exportable,
  index,
  now,
  onSelect,
  onToggleExport,
  records,
  selectByIndex,
  selectedId,
  style,
}: RowComponentProps<RowProps>) {
  const record = records[index];
  if (!record) return null;
  const selected = selectedId === record.id;
  return (
    <RequestRowContent
      addressOfRecord={addressOfRecord}
      compact={compact}
      exportChecked={exportIds.has(record.id)}
      exportable={exportable}
      focusable={selected || (selectedId === null && index === 0)}
      index={index}
      isLast={index === records.length - 1}
      now={now}
      onSelect={onSelect}
      onToggleExport={onToggleExport}
      record={record}
      selectByIndex={selectByIndex}
      selected={selected}
      style={style}
    />
  );
}

const RequestRowContent = memo(function RequestRowContent({
  addressOfRecord,
  compact,
  exportChecked,
  exportable,
  focusable,
  index,
  isLast,
  now,
  onSelect,
  onToggleExport,
  record,
  selectByIndex,
  selected,
  style,
}: RequestRowContentProps) {
  const s = useStyles();
  const { t } = useTranslation();
  const locale = useLocale();
  const address = useRouteAddress(addressOfRecord(record.id), () => onSelect(record.id));
  const severity = requestSeverity(record.status, record.error, record.clientDisconnected);
  const tokens = totalTokens(record);
  const rowError = errorLabel(record.error, t, record.status);
  const StatusIcon = severity === 'success' ? CheckmarkCircleRegular : DismissCircleRegular;

  const handleKeyDown = (event: KeyboardEvent<HTMLAnchorElement>) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onSelect(record.id);
    } else if (event.key === 'ArrowDown' && !isLast) {
      event.preventDefault();
      selectByIndex(index + 1);
    } else if (event.key === 'ArrowUp' && index > 0) {
      event.preventDefault();
      selectByIndex(index - 1);
    }
  };

  return (
    <div style={style} className={mergeClasses(s.selectionRow, selected && s.selected)}>
      {exportable && <Checkbox aria-label={t('requests.selectExport')} checked={exportChecked} onChange={() => onToggleExport(record.id)} />}
      <a
        {...address}
        aria-selected={selected}
        className={s.row}
        data-record-index={index}
        onKeyDown={handleKeyDown}
        role="option"
        tabIndex={focusable ? 0 : -1}
      >
        <div className="flex items-center gap-2 min-w-0">
          <StatusIcon aria-hidden="true" className={`${s[severity]} block flex-none`} fontSize={22} />
          <span className="sr-only">{t(`requests.status.${severity}`)}</span>
          <Text size={300} className="min-w-0 font-mono" truncate wrap={false}>
            {record.model ?? t('requests.unknownModel')}
          </Text>
          {/* These triggers stay unfocusable: the row is an `option` under a
            roving tabindex, and a focusable descendant breaks that stop. */}
          <Tooltip content={dateTime(record.startedAt, locale)} relationship="description">
            <Text size={200} className="ml-auto shrink-0 text-fui-fg3">
              {/* The narrow style, alone in the app: a trailing column in a dense
                virtualized row has to fit "4m ago" beside the model name. */}
              {relativeTime(record.startedAt, locale, { now, style: 'narrow' }) ?? shortDate(record.startedAt, locale)}
            </Text>
          </Tooltip>
        </div>
        <div className="flex items-center gap-2 min-w-0">
          <Tooltip content={`${record.method} ${record.path}`} relationship="description">
            <Text size={200} className={mergeClasses('min-w-0 flex-1 text-fui-fg3 font-mono', compact && 'min-w-16')} truncate wrap={false}>
              {record.path}
            </Text>
          </Tooltip>
          {/* Compact, the upstream chip gives way to the path rather than overflowing. */}
          {record.upstream && <span className={compact ? 'flex min-w-0 shrink' : 'contents'}><UpstreamBadge
            upstream={record.upstream}
            label={record.upstream.name}
          /></span>}
        </div>
        <div className="flex items-center gap-3 min-w-0 text-fui-fg3">
          <Tooltip content={t('requests.duration', { value: formatDuration(record.durationMs, locale) })} relationship="description">
            <span className="inline-flex items-center gap-1 shrink-0">
              <TimerRegular aria-hidden="true" className="block flex-none" fontSize={16} /> <Text size={200} className="tabular-nums">{formatDuration(record.durationMs, locale)}</Text>
            </span>
          </Tooltip>
          {record.ttftMs != null && (
            <Tooltip content={t('requests.ttft', { value: formatDuration(record.ttftMs, locale) })} relationship="description">
              <span className="inline-flex items-center gap-1 shrink-0">
                <FlashRegular aria-hidden="true" className="block flex-none" fontSize={16} /> <Text size={200} className="tabular-nums">{formatDuration(record.ttftMs, locale)}</Text>
              </span>
            </Tooltip>
          )}
          {/* Compact, the sizes give their room to the error or token count;
              the record itself still carries both bodies. */}
          {!compact && <>
            <Tooltip content={t('requests.requestBytes', { value: record.requestBytes })} relationship="description">
              <span className="inline-flex items-center gap-1 shrink-0">
                <ArrowUploadRegular aria-hidden="true" className="block flex-none" fontSize={16} /> <Text size={200} className="tabular-nums">{formatBytes(record.requestBytes, locale)}</Text>
              </span>
            </Tooltip>
            <Tooltip content={t('requests.responseBytes', { value: record.responseBytes })} relationship="description">
              <span className="inline-flex items-center gap-1 shrink-0">
                <ArrowDownloadRegular aria-hidden="true" className="block flex-none" fontSize={16} /> <Text size={200} className="tabular-nums">{formatBytes(record.responseBytes, locale)}</Text>
              </span>
            </Tooltip>
          </>}
          {rowError
            ? <TruncationTooltip content={rowError} relationship="label">
                {measureRef => <Text size={200} className={mergeClasses('ml-auto', s.error)} ref={measureRef} truncate wrap={false}>{rowError}</Text>}
              </TruncationTooltip>
            : <Text size={200} className="ml-auto text-fui-fg3 tabular-nums" truncate wrap={false}>
                {tokens === null ? NO_READING : `${formatCompactCount(tokens, locale)} tok`}
              </Text>}
        </div>
      </a>
    </div>
  );
}, areRowContentPropsEqual);

export function RequestListPanel(props: RequestListProps) {
  const { t } = useTranslation();
  const s = useStyles();
  const [exportIds, setExportIds] = useState<Set<string>>(new Set());
  const onToggleExport = useCallback((id: string) => setExportIds(current => { const next = new Set(current); if (next.has(id)) next.delete(id); else next.add(id); return next; }), []);
  const [listRef, setListRef] = useState<ListImperativeAPI | null>(null);
  const { hostProps } = useScrollAreaHost({ axes: 'vertical', noTabIndex: true, viewport: listRef?.element ?? null });
  const now = useNow(30_000);
  const compact = useMediaQuery(COMPACT_QUERY);
  const [toolsOpen, setToolsOpen] = useState(false);
  const toolsShown = !compact || toolsOpen || !props.onFilterChange;
  // A selection already made keeps its checkboxes and its export control in
  // view, so folding the toolbar never hides what it would act on.
  const exportable = toolsShown || exportIds.size > 0;
  const sortedApiKeys = useMemo(() => sortApiKeysByName(props.apiKeys), [props.apiKeys]);
  const selectedKey = sortedApiKeys.find(key => key.id === props.selectedKeyId)!;

  const { onRecordChange, records } = props;
  const recordsRef = useRef(records);
  useEffect(() => {
    recordsRef.current = records;
  }, [records]);
  const loadedIds = useMemo(() => records.map(record => record.id), [records]);
  const selectByIndex = useCallback((index: number) => {
    const record = recordsRef.current[index];
    if (!record) return;
    onRecordChange(record.id);
    listRef?.scrollToRow({ align: 'smart', index });
    window.requestAnimationFrame(() => listRef?.element?.querySelector<HTMLElement>(`[data-record-index="${index}"]`)?.focus());
  }, [listRef, onRecordChange]);

  const rowProps = useMemo<RowProps>(() => ({
    compact, exportable,
    exportIds, onToggleExport,
    addressOfRecord: props.addressOfRecord,
    now,
    onSelect: onRecordChange,
    records,
    selectedId: props.selectedRecordId,
    selectByIndex,
  }), [compact, exportable, exportIds, onToggleExport, now, onRecordChange, props.addressOfRecord, records, props.selectedRecordId, selectByIndex]);

  return (
    <div className="h-full min-h-0 flex flex-col">
      <Dropdown
        aria-label={t('requests.apiKey')}
        className={s.keySelector}
        selectedOptions={[props.selectedKeyId]}
        value={`${selectedKey.name} (${selectedKey.key.slice(-4)})`}
        onOptionSelect={(_, data) => data.optionValue !== undefined && props.onKeyChange(data.optionValue)}
      >
        {sortedApiKeys.map(key => <Option key={key.id} text={`${key.name} (${key.key.slice(-4)})`} value={key.id}>{key.name} ({key.key.slice(-4)})</Option>)}
      </Dropdown>
      <div className={mergeClasses(PANEL_INSET_CLASS, 'flex flex-col gap-2', s.toolbar)}>
        {props.onFilterChange && <RequestFilters
          beside={compact && <ToggleButton
            aria-expanded={toolsOpen}
            checked={toolsOpen}
            icon={<FilterRegular />}
            onClick={() => setToolsOpen(open => !open)}
          >
            {props.failures ? t('requests.toolsActive', { active: '1' }) : t('requests.tools')}
          </ToggleButton>}
          collapsed={!toolsShown}
          key={`${props.q}-${props.failures}`}
          q={props.q ?? ''}
          failures={props.failures ?? false}
          onChange={props.onFilterChange}
        />}
        {exportable && <BatchExport keyId={props.selectedKeyId} selected={exportIds} loadedIds={loadedIds} onChange={setExportIds} />}
      </div>
      {props.error && <OutcomeMessageBar className="!m-2" onDismiss={props.onDismissError}>{props.error}</OutcomeMessageBar>}
      {props.records.length === 0 ? (
        <EmptyState className="flex-1 p-6" title={t(props.q || props.failures ? 'requests.noMatches' : 'requests.empty')} />
      ) : (
        <div {...hostProps} className={mergeClasses(hostProps.className, 'flex-1 min-h-0')}>
          <List
            aria-label={t('requests.listLabel')}
            className={s.list}
            defaultHeight={620}
            listRef={setListRef}
            onRowsRendered={({ stopIndex }) => {
              if (props.hasOlder && stopIndex >= props.records.length - 8) props.onLoadOlder();
            }}
            overscanCount={5}
            role="listbox"
            rowComponent={RequestRow}
            rowCount={props.records.length}
            rowHeight={ROW_HEIGHT}
            rowProps={rowProps}
            style={LIST_STYLE}
          />
        </div>
      )}
    </div>
  );
}
