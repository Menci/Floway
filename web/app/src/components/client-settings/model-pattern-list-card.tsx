import { DeleteRegular, Info16Regular } from '@fluentui/react-icons';
import { Fragment, type ReactNode, useRef, useState } from 'react';

import { useTranslation } from '../../i18n/translation';
import { ChoiceDropdown, formatInheritedLabel } from './controls';
import {
  isValidModelPattern,
  matchModelPattern,
  matchModelPatterns,
  type ResolvedSettingValue,
} from '@floway-dev/gateway-contracts';
import {
  moveItem,
  OutcomeMessageBar,
  ReorderHandle,
  SettingsExpander,
  TooltipIconButton,
  useReorderList,
} from '@floway-dev/web-ui';
import { RegexInput } from '@floway-dev/web-ui/regex-input';
import {
  Button,
  Field,
  Text,
  Tooltip,
  makeStyles,
} from '@floway-dev/web-winui';

const MAX_VISIBLE_MATCHED_SLUGS = 3;
const LIST_CLASS = 'grid gap-2 list-none m-0 p-0';

const useStyles = makeStyles({
  row: {
    alignItems: 'start',
    columnGap: '8px',
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr) auto',
    paddingInlineStart: '10px',
    position: 'relative',
  },
  // WinUI 3 selection indicator pill (3px x 16px, 1.5px radius) anchored to the
  // vertical center of the 34px RegexInput box so validation messages below do
  // not shift the pill off the input line.
  // https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/CommonStyles/ListViewItem_themeresources.xaml#L57-L60
  activePill: {
    backgroundColor: 'var(--winui-accent-fill-default)',
    borderRadius: '1.5px',
    height: '16px',
    insetInlineStart: 0,
    pointerEvents: 'none',
    position: 'absolute',
    top: '9px',
    width: '3px',
  },
  rowActions: {
    alignItems: 'center',
    display: 'inline-flex',
    flexShrink: 0,
    height: '34px',
    justifyContent: 'flex-end',
  },
  caption: {
    color: 'var(--winui-text-fill-secondary)',
    marginTop: '4px',
    overflowWrap: 'anywhere',
  },
});

type PatternListMode = 'inherit' | 'empty' | 'custom';

const areRuleListsEqual = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((pattern, index) => pattern === b[index]);

export type ModelPatternPreview =
  | { readonly status: 'ready'; readonly modelIds: readonly string[] }
  | { readonly status: 'error'; readonly message: string };

export function ModelPatternListCard({
  defaultSeed,
  description,
  disabled = false,
  emptyLabel,
  header,
  icon,
  inheritedEmptyLabel,
  matchMode,
  noMatchLabel,
  onChange,
  parent,
  patternPlaceholder,
  preview,
  rulesHint,
  value,
}: {
  defaultSeed: string;
  description: string;
  disabled?: boolean | undefined;
  emptyLabel: string;
  header: string;
  icon: ReactNode;
  inheritedEmptyLabel?: string | undefined;
  matchMode: 'first' | 'all';
  noMatchLabel?: string | undefined;
  onChange: (next: readonly string[] | undefined) => void;
  parent: ResolvedSettingValue<readonly string[]>;
  patternPlaceholder: string;
  preview?: ModelPatternPreview | undefined;
  rulesHint: string;
  value: readonly string[] | undefined;
}) {
  const styles = useStyles();
  const { t } = useTranslation();
  // Tracks whether Custom was chosen deliberately (via the mode dropdown or a
  // previously saved override) rather than forked implicitly by editing an
  // inherited rule list. Implicit forks snap back to Inherit when edited back
  // to match `parent.value`; explicit Custom overrides stay pinned.
  const [explicitCustom, setExplicitCustom] = useState(() => value !== undefined && value.length > 0);
  const [touched, setTouched] = useState<ReadonlySet<number>>(() => new Set());
  const inputRefs = useRef<Array<HTMLInputElement | null>>([]);
  const nextRowKeyRef = useRef(2);

  if (value === undefined && explicitCustom) setExplicitCustom(false);

  const mode: PatternListMode = value === undefined ? 'inherit' : value.length === 0 ? 'empty' : 'custom';
  const effectiveRules = value ?? parent.value;
  const hasInvalid = value?.some(pattern => !isValidModelPattern(pattern)) ?? false;

  const [rowIds, setRowIds] = useState<number[]>(() => effectiveRules.map((_, index) => index + 1));
  const [trailingKey, setTrailingKey] = useState<number>(() => effectiveRules.length + 1);

  const allocateRowKey = () => {
    const base = Math.max(nextRowKeyRef.current, trailingKey, ...rowIds, 0) + 1;
    nextRowKeyRef.current = base;
    return base;
  };
  if (rowIds.length !== effectiveRules.length) {
    const start = Math.max(0, trailingKey, ...rowIds);
    const synced = effectiveRules.map((_, index) => rowIds[index] ?? start + index + 1);
    setRowIds(synced);
    if (synced.includes(trailingKey)) setTrailingKey(start + effectiveRules.length + 2);
  }

  const commitRules = (next: readonly string[]) => {
    if (!explicitCustom && parent.value.length > 0 && areRuleListsEqual(next, parent.value)) {
      onChange(undefined);
      return;
    }
    onChange(next);
  };

  const reorder = useReorderList({
    disabled,
    length: effectiveRules.length,
    onReorder: (from, to) => {
      setRowIds(prev => moveItem(prev, from, to));
      setTouched(new Set());
      commitRules(moveItem(effectiveRules, from, to));
    },
  });

  const matches = () => {
    if (hasInvalid || preview?.status !== 'ready') return [];
    if (matchMode === 'all') return matchModelPatterns(preview.modelIds, effectiveRules);
    const first = matchModelPattern(preview.modelIds, effectiveRules);
    return first ? [first] : [];
  };
  const matchedEntries = matches();
  const activePatternIndexes = new Set(matchedEntries.map(entry => entry.patternIndex));

  const customLabel = t('settings.client.modelPatterns.custom');
  const inheritLabel = formatInheritedLabel(
    parent.value.length === 0 ? (inheritedEmptyLabel ?? emptyLabel) : customLabel,
    parent.source,
    t,
  );

  const updateRule = (index: number, nextPattern: string) => {
    // Clearing the final rule back to empty collapses it seamlessly into the
    // trailing empty row (preserving its React key and focus) so two blank
    // boxes never stack and the remaining custom rules stay valid.
    if (nextPattern === '' && index === effectiveRules.length - 1 && effectiveRules.length > 1) {
      setTrailingKey(rowIds[index] ?? allocateRowKey());
      setRowIds(prev => prev.slice(0, -1));
      setTouched(prev => {
        const nextTouched = new Set(prev);
        nextTouched.delete(index);
        return nextTouched;
      });
      commitRules(effectiveRules.slice(0, -1));
      return;
    }
    const next = [...effectiveRules];
    next[index] = nextPattern;
    commitRules(next);
  };

  const handleTrailingChange = (nextPattern: string) => {
    if (nextPattern === '') return;
    // Promote the trailing row's React key into `rowIds` so the input keeps
    // DOM identity, caret position, and IME composition while a fresh blank
    // row appears beneath it.
    setRowIds(prev => [...prev, trailingKey]);
    setTrailingKey(allocateRowKey());
    commitRules([...effectiveRules, nextPattern]);
  };

  const removeRule = (index: number) => {
    if (effectiveRules.length <= 1) return;
    const next = effectiveRules.filter((_, i) => i !== index);
    setRowIds(prev => prev.filter((_, i) => i !== index));
    setTouched(new Set());
    commitRules(next);
    queueMicrotask(() => inputRefs.current[Math.min(index, next.length - 1)]?.focus());
  };

  const expandable = mode === 'custom' || (mode === 'inherit' && parent.value.length > 0);
  const showTrailingRow = effectiveRules.length === 0 || effectiveRules[effectiveRules.length - 1]!.trim() !== '';
  const actionsClass = `${styles.rowActions} ${effectiveRules.length > 1 ? 'w-[48px]' : 'w-[24px]'}`;

  const handleModeSelect = (selected: PatternListMode) => {
    setTouched(new Set());
    if (selected === 'inherit' || selected === 'empty') {
      setExplicitCustom(false);
      onChange(selected === 'inherit' ? undefined : []);
      return;
    }
    setExplicitCustom(true);
    if (value !== undefined && value.length > 0) return;
    const seeded = value === undefined && parent.value.length > 0 ? [...parent.value] : [defaultSeed];
    setRowIds(seeded.map(() => allocateRowKey()));
    setTrailingKey(allocateRowKey());
    onChange(seeded);
  };

  const renderStatusContent = (): ReactNode => {
    if (preview?.status === 'error') {
      return t('settings.client.modelPatterns.previewUnavailable');
    }
    if (preview?.status !== 'ready' || hasInvalid) {
      return t(matchMode === 'all'
        ? 'settings.client.modelPatterns.fallbackPending'
        : 'settings.client.modelPatterns.matchedPending');
    }
    if (matchedEntries.length === 0) {
      return noMatchLabel ?? t('settings.client.modelPatterns.noMatch');
    }
    const visibleMatches = matchedEntries.slice(0, MAX_VISIBLE_MATCHED_SLUGS);
    const overflowCount = matchedEntries.length - visibleMatches.length;
    return (
      <>
        {t(matchMode === 'all'
          ? 'settings.client.modelPatterns.fallbackPrefix'
          : 'settings.client.modelPatterns.matchedPrefix')}
        {visibleMatches.map((entry, idx) => (
          <Fragment key={entry.modelId}>
            {idx > 0 && <span className="font-mono">, </span>}
            <code className="text-fui-fg1">{entry.modelId}</code>
          </Fragment>
        ))}
        {overflowCount > 0 && t('settings.client.modelPatterns.matchedOverflow', { count: overflowCount })}
      </>
    );
  };

  return (
    <SettingsExpander
      action={(
        <ChoiceDropdown<PatternListMode>
          disabled={disabled}
          label={header}
          onSelect={handleModeSelect}
          options={[
            { value: 'inherit', label: inheritLabel },
            { value: 'empty', label: emptyLabel },
            { value: 'custom', label: customLabel, onClick: () => setExplicitCustom(true) },
          ]}
          value={mode}
        />
      )}
      description={description}
      expandable={expandable}
      header={header}
      icon={icon}
      revealOn={mode === 'custom' || hasInvalid}
    >
      {expandable && (
        <div className="grid gap-2">
          {preview?.status === 'error' && (
            <OutcomeMessageBar intent="warning">{preview.message}</OutcomeMessageBar>
          )}

          <ol
            aria-label={t('settings.client.modelPatterns.rules')}
            {...reorder.listProps(LIST_CLASS)}
          >
            {[...effectiveRules, ...(showTrailingRow ? [null] : [])].map((pattern, index) => {
              if (pattern === null) {
                return (
                  <li className={styles.row} key={trailingKey}>
                    <Field className="min-w-0">
                      <RegexInput
                        aria-label={t('settings.client.modelPatterns.rule', { number: effectiveRules.length + 1 })}
                        disabled={disabled}
                        onChange={handleTrailingChange}
                        placeholder={t('settings.client.modelPatterns.addRulePlaceholder')}
                        value=""
                      />
                    </Field>
                    <div aria-hidden className={actionsClass} />
                  </li>
                );
              }
              const showError = value !== undefined && !isValidModelPattern(pattern) && (touched.has(index) || pattern !== '');
              return (
                <li
                  {...reorder.itemProps(index, styles.row)}
                  key={rowIds[index] ?? index}
                >
                  <Field
                    className="min-w-0"
                    validationMessage={showError
                      ? t(pattern.trim() === ''
                          ? 'settings.client.modelPatterns.required'
                          : 'settings.client.modelPatterns.invalidRegex')
                      : undefined}
                    validationState={showError ? 'error' : 'none'}
                  >
                    <RegexInput
                      aria-label={t('settings.client.modelPatterns.rule', { number: index + 1 })}
                      disabled={disabled}
                      inputRef={node => {
                        inputRefs.current[index] = node;
                      }}
                      onBlur={() => setTouched(prev => new Set(prev).add(index))}
                      onChange={nextPattern => updateRule(index, nextPattern)}
                      placeholder={patternPlaceholder}
                      value={pattern}
                    />
                  </Field>
                  <div className={actionsClass}>
                    {effectiveRules.length > 1 && (
                      <ReorderHandle
                        {...reorder.handleProps(index)}
                        label={t('settings.client.modelPatterns.reorderRule', { number: index + 1 })}
                      />
                    )}
                    <TooltipIconButton
                      danger
                      disabled={disabled || effectiveRules.length <= 1}
                      icon={<DeleteRegular />}
                      label={t('settings.client.modelPatterns.removeRule', { number: index + 1 })}
                      onClick={() => removeRule(index)}
                    />
                  </div>
                  {activePatternIndexes.has(index) && <span aria-hidden className={styles.activePill} />}
                </li>
              );
            })}
          </ol>

          <div className="flex items-start gap-1 mt-[2px] ps-[6px]">
            <Tooltip content={rulesHint} relationship="description">
              <Button
                appearance="subtle"
                aria-label={t('settings.client.modelPatterns.rulesHintLabel')}
                className="text-fui-fg2 shrink-0"
                icon={<Info16Regular />}
                size="small"
                type="button"
              />
            </Tooltip>
            <Text className={styles.caption} role="status" size={200}>{renderStatusContent()}</Text>
          </div>
        </div>
      )}
    </SettingsExpander>
  );
}
