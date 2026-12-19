import { DeleteRegular, Info16Regular, ShieldCheckmark24Regular } from '@fluentui/react-icons';
import { useRef, useState } from 'react';

import type { ApiResult } from '../../api/client';
import type { ControlPlaneModel } from '../../api/types';
import { useTranslation } from '../../i18n/translation';
import { formatInheritedLabel } from './overridable-controls';
import {
  DEFAULT_CODEX_AUTO_APPROVAL_PATTERN,
  isValidCodexAutoApprovalPattern,
  matchCodexAutoApprovalModel,
  type ResolvedSettingValue,
} from '@floway-dev/gateway-contracts';
import { modelSupportsTextChat } from '@floway-dev/upstream-shared';
import {
  Dropdown,
  LISTBOX_POSITIONING,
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
  Option,
  Text,
  Tooltip,
  makeStyles,
  mergeClasses,
} from '@floway-dev/web-winui';

const DROPDOWN_POSITIONING = { ...LISTBOX_POSITIONING, align: 'end' } as const;

const useStyles = makeStyles({
  body: {
    display: 'grid',
    rowGap: '8px',
  },
  list: {
    display: 'grid',
    listStyleType: 'none',
    margin: 0,
    padding: 0,
    rowGap: '8px',
  },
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
  winnerPill: {
    backgroundColor: 'var(--winui-accent-fill-default)',
    borderRadius: '1.5px',
    height: '16px',
    insetInlineStart: 0,
    pointerEvents: 'none',
    position: 'absolute',
    top: '9px',
    width: '3px',
  },
  ruleField: {
    minWidth: 0,
  },
  rowActions: {
    alignItems: 'center',
    display: 'inline-flex',
    flexShrink: 0,
    height: '34px',
    justifyContent: 'flex-end',
  },
  rowActionsSingle: {
    width: '24px',
  },
  rowActionsPair: {
    width: '48px',
  },
  statusLine: {
    alignItems: 'center',
    columnGap: '4px',
    display: 'flex',
    marginTop: '2px',
    paddingInlineStart: '6px',
  },
  infoButton: {
    color: 'var(--winui-text-fill-secondary)',
    flexShrink: 0,
  },
  caption: {
    color: 'var(--winui-text-fill-secondary)',
    overflowWrap: 'anywhere',
  },
  matchedSlug: {
    color: 'var(--winui-text-fill-primary)',
  },
});

export type CodexApprovalMode = 'inherit' | 'auto' | 'custom';

export const codexApprovalModeFor = (value: readonly string[] | undefined): CodexApprovalMode => {
  if (value === undefined) return 'inherit';
  if (value.length === 0) return 'auto';
  return 'custom';
};

const areRuleListsEqual = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((pattern, index) => pattern === b[index]);

export type CodexModelsPreview =
  | { readonly status: 'ready'; readonly modelIds: readonly string[] }
  | { readonly status: 'error'; readonly message: string };

export const codexPreviewFromModelsResult = (
  result: ApiResult<{ data: readonly ControlPlaneModel[] }>,
): CodexModelsPreview =>
  result.error
    ? { status: 'error', message: result.error.message }
    : {
        status: 'ready',
        modelIds: result.data.data
          .filter(model => modelSupportsTextChat(model) && model.unlisted !== true)
          .map(model => model.id),
      };

export interface CodexAutoApprovalCardProps {
  disabled?: boolean | undefined;
  onChange: (next: readonly string[] | undefined) => void;
  parent: ResolvedSettingValue<readonly string[]>;
  preview?: CodexModelsPreview | undefined;
  value: readonly string[] | undefined;
}

export function CodexAutoApprovalCard({
  disabled = false,
  onChange,
  parent,
  preview,
  value,
}: CodexAutoApprovalCardProps) {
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

  if (value === undefined && explicitCustom) {
    setExplicitCustom(false);
  }

  const mode = codexApprovalModeFor(value);
  const effectiveRules = value ?? parent.value;
  const hasInvalid = value?.some(pattern => !isValidCodexAutoApprovalPattern(pattern)) ?? false;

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

  const matched = !hasInvalid && preview?.status === 'ready'
    ? matchCodexAutoApprovalModel(preview.modelIds, effectiveRules)
    : null;

  const parentModeLabel = parent.value.length === 0
    ? t('settings.client.codexAutoApproval.auto')
    : t('settings.client.codexAutoApproval.custom');
  const inheritLabel = formatInheritedLabel(parentModeLabel, parent.source, t);

  const labels: Record<CodexApprovalMode, string> = {
    inherit: inheritLabel,
    auto: t('settings.client.codexAutoApproval.auto'),
    custom: t('settings.client.codexAutoApproval.custom'),
  };

  const handleModeSelect = (selected: CodexApprovalMode) => {
    setTouched(new Set());
    if (selected === 'inherit') {
      setExplicitCustom(false);
      onChange(undefined);
      return;
    }
    if (selected === 'auto') {
      setExplicitCustom(false);
      onChange([]);
      return;
    }
    setExplicitCustom(true);
    if (value !== undefined && value.length > 0) return;
    const seeded = value === undefined && parent.value.length > 0
      ? [...parent.value]
      : [DEFAULT_CODEX_AUTO_APPROVAL_PATTERN];
    setRowIds(seeded.map(() => allocateRowKey()));
    setTrailingKey(allocateRowKey());
    onChange(seeded);
  };

  const updateRule = (index: number, nextPattern: string) => {
    // Clearing the final rule back to empty collapses it seamlessly into the
    // trailing empty row (preserving its React key and focus) so two blank
    // boxes never stack and the remaining custom rules stay valid.
    if (nextPattern === '' && index === effectiveRules.length - 1 && effectiveRules.length > 1) {
      const demotedKey = rowIds[index] ?? allocateRowKey();
      setTrailingKey(demotedKey);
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
    const promotedKey = trailingKey;
    setRowIds(prev => [...prev, promotedKey]);
    setTrailingKey(allocateRowKey());
    commitRules([...effectiveRules, nextPattern]);
  };

  const removeRule = (index: number) => {
    if (effectiveRules.length <= 1) return;
    const next = effectiveRules.filter((_, i) => i !== index);
    setRowIds(prev => prev.filter((_, i) => i !== index));
    setTouched(new Set());
    commitRules(next);
    const nextFocus = index < next.length ? index : next.length - 1;
    queueMicrotask(() => inputRefs.current[nextFocus]?.focus());
  };

  const header = t('settings.client.codexAutoApproval.title');
  const description = t('settings.client.codexAutoApproval.description');

  const action = (
    <Dropdown
      aria-label={header}
      disabled={disabled}
      listWidth="content"
      onOptionSelect={(_, data) => {
        if (data.optionValue === undefined) return;
        handleModeSelect(data.optionValue as CodexApprovalMode);
      }}
      positioning={DROPDOWN_POSITIONING}
      selectedOptions={[mode]}
      value={labels[mode]}
    >
      <Option text={labels.inherit} value="inherit">{labels.inherit}</Option>
      <Option text={labels.auto} value="auto">{labels.auto}</Option>
      <Option
        onClick={() => setExplicitCustom(true)}
        text={labels.custom}
        value="custom"
      >
        {labels.custom}
      </Option>
    </Dropdown>
  );

  const expandable = mode === 'custom' || (mode === 'inherit' && parent.value.length > 0);

  const showTrailingRow = effectiveRules.length === 0
    || effectiveRules[effectiveRules.length - 1]!.trim() !== '';
  const actionsWidthClass = effectiveRules.length > 1
    ? styles.rowActionsPair
    : styles.rowActionsSingle;

  const renderStatusText = () => {
    if (preview?.status === 'error') {
      return (
        <Text className={styles.caption} role="status" size={200}>
          {t('settings.client.codexAutoApproval.previewUnavailable')}
        </Text>
      );
    }
    if (preview?.status !== 'ready' || hasInvalid) {
      return (
        <Text className={styles.caption} role="status" size={200}>
          {t('settings.client.codexAutoApproval.matched')} —
        </Text>
      );
    }
    if (matched === null) {
      return (
        <Text className={styles.caption} role="status" size={200}>
          {t('settings.client.codexAutoApproval.noMatch')}
        </Text>
      );
    }
    return (
      <Text className={styles.caption} role="status" size={200}>
        {t('settings.client.codexAutoApproval.matched')}{' '}
        <code className={styles.matchedSlug}>{matched.slug}</code>
      </Text>
    );
  };

  return (
    <SettingsExpander
      action={action}
      description={description}
      expandable={expandable}
      header={header}
      icon={<ShieldCheckmark24Regular />}
      revealOn={mode === 'custom' || hasInvalid}
    >
      {expandable && (
        <div className={styles.body}>
          {preview?.status === 'error' && (
            <OutcomeMessageBar intent="warning">{preview.message}</OutcomeMessageBar>
          )}

          <ol
            aria-label={t('settings.client.codexAutoApproval.rules')}
            {...reorder.listProps(styles.list)}
          >
            {[
              ...effectiveRules.map((pattern, index) => ({
                kind: 'rule' as const,
                key: rowIds[index] ?? index,
                index,
                pattern,
              })),
              ...(showTrailingRow ? [{ kind: 'trailing' as const, key: trailingKey }] : []),
            ].map(entry => {
              if (entry.kind === 'trailing') {
                return (
                  <li className={styles.row} key={entry.key}>
                    <Field className={styles.ruleField}>
                      <RegexInput
                        aria-label={t('settings.client.codexAutoApproval.rule', { number: effectiveRules.length + 1 })}
                        disabled={disabled}
                        onChange={handleTrailingChange}
                        placeholder={t('settings.client.codexAutoApproval.addRulePlaceholder')}
                        value=""
                      />
                    </Field>
                    <div aria-hidden className={mergeClasses(styles.rowActions, actionsWidthClass)} />
                  </li>
                );
              }
              const { index, pattern } = entry;
              const valid = isValidCodexAutoApprovalPattern(pattern);
              const showError = value !== undefined && !valid && (touched.has(index) || pattern !== '');
              const isWinner = matched?.patternIndex === index;
              return (
                <li
                  {...reorder.itemProps(index, styles.row)}
                  key={entry.key}
                >
                  <Field
                    className={styles.ruleField}
                    validationMessage={showError
                      ? t(pattern.trim() === ''
                          ? 'settings.client.codexAutoApproval.required'
                          : 'settings.client.codexAutoApproval.invalidRegex')
                      : undefined}
                    validationState={showError ? 'error' : 'none'}
                  >
                    <RegexInput
                      aria-label={t('settings.client.codexAutoApproval.rule', { number: index + 1 })}
                      disabled={disabled}
                      inputRef={node => {
                        inputRefs.current[index] = node;
                      }}
                      onBlur={() => setTouched(prev => new Set(prev).add(index))}
                      onChange={nextPattern => updateRule(index, nextPattern)}
                      placeholder="gpt-.*-luna"
                      value={pattern}
                    />
                  </Field>
                  <div className={mergeClasses(styles.rowActions, actionsWidthClass)}>
                    {effectiveRules.length > 1 && (
                      <ReorderHandle
                        {...reorder.handleProps(index)}
                        label={t('settings.client.codexAutoApproval.reorderRule', { number: index + 1 })}
                      />
                    )}
                    <TooltipIconButton
                      danger
                      disabled={disabled || effectiveRules.length <= 1}
                      icon={<DeleteRegular />}
                      label={t('settings.client.codexAutoApproval.removeRule', { number: index + 1 })}
                      onClick={() => removeRule(index)}
                    />
                  </div>
                  {isWinner && <span aria-hidden className={styles.winnerPill} />}
                </li>
              );
            })}
          </ol>

          <div className={styles.statusLine}>
            <Tooltip content={t('settings.client.codexAutoApproval.rulesHint')} relationship="description">
              <Button
                appearance="subtle"
                aria-label={t('settings.client.codexAutoApproval.rulesHintLabel')}
                className={styles.infoButton}
                icon={<Info16Regular />}
                size="small"
                type="button"
              />
            </Tooltip>
            {renderStatusText()}
          </div>
        </div>
      )}
    </SettingsExpander>
  );
}
