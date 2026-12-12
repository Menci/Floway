import { AddRegular, CheckmarkCircle16Filled, DeleteRegular, ShieldCheckmark24Regular } from '@fluentui/react-icons';
import { useRef, useState } from 'react';

import { findMatchedCodexApprovalRule, type CodexModelsPreviewState } from './codex-preview';
import { formatInheritedLabel } from './overridable-controls';
import { fluentComponents } from '../../fluent';
import { type TFunction, useTranslation } from '../../i18n/translation';
import { Dropdown, Input, LISTBOX_POSITIONING } from '../ui/fluent-form-controls';
import { moveItem, ReorderHandle, useReorderList } from '../ui/reorder-list';
import { SettingsCard, SettingsExpander, SettingsExpanderItem } from '../ui/settings-card';
import { StatusBadge } from '../ui/status-badge';
import { TooltipIconButton } from '../ui/tooltip-icon-button';
import {
  isValidCodexAutoApprovalPattern,
  type ResolvedSettingValue,
} from '@floway-dev/protocols/browser';

const { Button, Field, Option, Text, Tooltip, makeStyles, mergeClasses } = fluentComponents;

const DROPDOWN_POSITIONING = { ...LISTBOX_POSITIONING, align: 'end' } as const;

// Matches SettingsExpanderItem's WinUI inset (16px card padding + 46px icon column)
// and trailing chevron gutter (36px) so flush rule rows align directly under the
// expander header text and trailing control column.
const ICON_COLUMN_INSET = '62px';

const useStyles = makeStyles({
  ruleList: {
    listStyleType: 'none',
    margin: 0,
    padding: 0,
  },
  ruleRow: {
    alignItems: 'center',
    backgroundColor: 'var(--winui-card-background-fill-secondary)',
    borderTopStyle: 'solid',
    borderTopWidth: '1px',
    borderTopColor: 'var(--winui-card-stroke-default)',
    boxSizing: 'border-box',
    display: 'grid',
    gridTemplateColumns: '20px minmax(0, 1fr) auto',
    columnGap: '8px',
    minHeight: '52px',
    paddingBlock: '8px',
    paddingInlineEnd: '36px',
    paddingInlineStart: ICON_COLUMN_INSET,
    '@container floway-settings-row (width < 476px)': {
      paddingInlineEnd: '16px',
    },
    '@container floway-settings-row (width < 286px)': {
      paddingInlineStart: '16px',
    },
  },
  ruleRowFirst: {
    borderTopWidth: 0,
  },
  rank: {
    color: 'var(--winui-text-fill-secondary)',
    fontVariantNumeric: 'tabular-nums',
    textAlign: 'center',
    userSelect: 'none',
  },
  ruleField: {
    minWidth: 0,
  },
  rowActions: {
    alignItems: 'center',
    display: 'inline-flex',
    columnGap: '2px',
    flexShrink: 0,
  },
  matchIcon: {
    color: 'var(--colorPaletteGreenForeground1)',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '24px',
    height: '24px',
  },
  monoText: {
    fontFamily: 'var(--fontFamilyMonospace)',
  },
  footerRow: {
    alignItems: 'center',
    backgroundColor: 'var(--winui-card-background-fill-secondary)',
    borderTopStyle: 'solid',
    borderTopWidth: '1px',
    borderTopColor: 'var(--winui-card-stroke-default)',
    boxSizing: 'border-box',
    display: 'flex',
    minHeight: '52px',
    paddingBlock: '8px',
    paddingInlineEnd: '36px',
    paddingInlineStart: ICON_COLUMN_INSET,
    '@container floway-settings-row (width < 476px)': {
      paddingInlineEnd: '16px',
    },
    '@container floway-settings-row (width < 286px)': {
      paddingInlineStart: '16px',
    },
  },
});

export type CodexApprovalMode = 'inherit' | 'codex' | 'custom';

export const codexApprovalModeFor = (value: readonly string[] | undefined): CodexApprovalMode => {
  if (value === undefined) return 'inherit';
  if (value.length === 0) return 'codex';
  return 'custom';
};

export const summarizeCodexRules = (patterns: readonly string[], t: TFunction): string => {
  if (patterns.length === 0) return t('settings.client.codexAutoApproval.codexChooses');
  if (patterns.length === 1) return patterns[0]!;
  return t('settings.client.codexAutoApproval.ruleCount', { count: patterns.length });
};

export interface CodexAutoApprovalCardProps {
  disabled?: boolean | undefined;
  onChange: (next: readonly string[] | undefined) => void;
  parent: ResolvedSettingValue<readonly string[]>;
  preview?: CodexModelsPreviewState | undefined;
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
  const [openOnCustomSelect, setOpenOnCustomSelect] = useState(false);
  const [touched, setTouched] = useState<ReadonlySet<number>>(() => new Set());
  const addRuleButtonRef = useRef<HTMLButtonElement>(null);
  const inputRefs = useRef<Array<HTMLInputElement | null>>([]);
  const nextRowKeyRef = useRef(1);

  const mode = codexApprovalModeFor(value);
  const effectiveRules = value ?? parent.value;
  const hasInvalid = value?.some(pattern => !isValidCodexAutoApprovalPattern(pattern)) ?? false;

  const [rowIds, setRowIds] = useState<number[]>(() => effectiveRules.map((_, index) => index + 1));
  const allocateRowKey = () => {
    const base = Math.max(nextRowKeyRef.current, ...rowIds, 0) + 1;
    nextRowKeyRef.current = base;
    return base;
  };
  if (rowIds.length !== effectiveRules.length) {
    const start = Math.max(0, ...rowIds);
    const synced = effectiveRules.map((_, index) => rowIds[index] ?? start + index + 1);
    setRowIds(synced);
  }

  const reorder = useReorderList({
    disabled,
    length: effectiveRules.length,
    onReorder: (from, to) => {
      setRowIds(prev => moveItem(prev, from, to));
      setTouched(new Set());
      onChange(moveItem(effectiveRules, from, to));
    },
  });

  const matched = !hasInvalid && preview?.status === 'ready'
    ? findMatchedCodexApprovalRule(preview.slugs, effectiveRules)
    : null;

  const inheritLabel = formatInheritedLabel(
    summarizeCodexRules(parent.value, t),
    parent.source,
    t,
  );
  const labels: Record<CodexApprovalMode, string> = {
    inherit: inheritLabel,
    codex: t('settings.client.codexAutoApproval.codexChooses'),
    custom: t('settings.client.codexAutoApproval.custom'),
  };

  const handleModeSelect = (selected: CodexApprovalMode) => {
    setTouched(new Set());
    if (selected === 'inherit') {
      setOpenOnCustomSelect(false);
      onChange(undefined);
      return;
    }
    if (selected === 'codex') {
      setOpenOnCustomSelect(false);
      onChange([]);
      return;
    }
    setOpenOnCustomSelect(true);
    if (value !== undefined && value.length > 0) return;
    const seeded = parent.value.length > 0 ? [...parent.value] : [''];
    setRowIds(seeded.map(() => allocateRowKey()));
    onChange(seeded);
  };

  const updateRule = (index: number, nextPattern: string) => {
    const next = [...effectiveRules];
    next[index] = nextPattern;
    onChange(next);
  };

  const appendRule = () => {
    const next = [...effectiveRules, ''];
    setRowIds(prev => [...prev, allocateRowKey()]);
    onChange(next);
    const focusIndex = next.length - 1;
    queueMicrotask(() => inputRefs.current[focusIndex]?.focus());
  };

  const removeRule = (index: number) => {
    const next = effectiveRules.filter((_, i) => i !== index);
    setRowIds(prev => prev.filter((_, i) => i !== index));
    setTouched(new Set());
    onChange(next);
    if (next.length === 0) {
      queueMicrotask(() => addRuleButtonRef.current?.focus());
    } else {
      const nextFocus = index < next.length ? index : next.length - 1;
      queueMicrotask(() => inputRefs.current[nextFocus]?.focus());
    }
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
      <Option text={labels.codex} value="codex">{labels.codex}</Option>
      <Option text={labels.custom} value="custom">{labels.custom}</Option>
    </Dropdown>
  );

  const expandable = mode === 'custom' || (mode === 'inherit' && parent.value.length > 0);
  if (!expandable) {
    return (
      <SettingsCard
        action={action}
        description={description}
        header={header}
        icon={<ShieldCheckmark24Regular />}
      />
    );
  }

  const renderPreviewBadge = () => {
    if (preview === undefined || preview.status === 'loading') return null;
    if (preview.status === 'error') {
      return <StatusBadge tone="warning">{t('settings.client.codexAutoApproval.previewUnavailable')}</StatusBadge>;
    }
    if (hasInvalid) {
      return <StatusBadge tone="neutral">—</StatusBadge>;
    }
    if (matched === null) {
      return <StatusBadge tone="neutral">{t('settings.client.codexAutoApproval.noMatch')}</StatusBadge>;
    }
    return (
      <StatusBadge tone="success">
        <span className={styles.monoText}>{matched.slug}</span>
      </StatusBadge>
    );
  };

  const showPreviewRow = preview !== undefined && preview.status !== 'loading';

  return (
    <SettingsExpander
      action={action}
      contentFlush
      defaultOpen={openOnCustomSelect}
      description={description}
      header={header}
      icon={<ShieldCheckmark24Regular />}
      revealOn={openOnCustomSelect || hasInvalid}
    >
      {showPreviewRow && (
        <SettingsExpanderItem
          action={renderPreviewBadge()}
          header={t('settings.client.codexAutoApproval.matched')}
        />
      )}

      <ol
        aria-label={t('settings.client.codexAutoApproval.rules')}
        {...reorder.listProps(styles.ruleList)}
      >
        {effectiveRules.map((pattern, index) => {
          const valid = isValidCodexAutoApprovalPattern(pattern);
          const showError = value !== undefined && !valid && (touched.has(index) || pattern !== '');
          const isWinner = matched?.ruleIndex === index;
          return (
            <li
              {...reorder.itemProps(index, mergeClasses(styles.ruleRow, !showPreviewRow && index === 0 && styles.ruleRowFirst))}
              key={rowIds[index] ?? index}
            >
              <Text className={styles.rank} size={200}>{index + 1}</Text>
              <Field
                className={styles.ruleField}
                validationMessage={showError
                  ? t(pattern.trim() === ''
                      ? 'settings.client.codexAutoApproval.required'
                      : 'settings.client.codexAutoApproval.invalidRegex')
                  : undefined}
                validationState={showError ? 'error' : 'none'}
              >
                <Input
                  aria-label={t('settings.client.codexAutoApproval.rule', { number: index + 1 })}
                  autoComplete="off"
                  disabled={disabled}
                  input={{
                    className: 'font-mono',
                    ref: node => {
                      inputRefs.current[index] = node;
                    },
                  }}
                  onBlur={() => setTouched(prev => new Set(prev).add(index))}
                  onChange={(_, data) => updateRule(index, data.value)}
                  placeholder="gpt-.*-luna"
                  spellCheck={false}
                  value={pattern}
                />
              </Field>
              <div className={styles.rowActions}>
                {isWinner && (
                  <Tooltip content={matched.slug} relationship="label">
                    <span className={styles.matchIcon}>
                      <CheckmarkCircle16Filled />
                    </span>
                  </Tooltip>
                )}
                {effectiveRules.length > 1 && (
                  <ReorderHandle
                    {...reorder.handleProps(index)}
                    label={t('settings.client.codexAutoApproval.reorderRule', { number: index + 1 })}
                  />
                )}
                <TooltipIconButton
                  danger
                  disabled={disabled}
                  icon={<DeleteRegular />}
                  label={t('settings.client.codexAutoApproval.removeRule', { number: index + 1 })}
                  onClick={() => removeRule(index)}
                />
              </div>
            </li>
          );
        })}
      </ol>

      <div className={styles.footerRow}>
        <Button
          disabled={disabled}
          icon={<AddRegular />}
          onClick={appendRule}
          ref={addRuleButtonRef}
          size="small"
          type="button"
        >
          {t('settings.client.codexAutoApproval.addRule')}
        </Button>
      </div>
    </SettingsExpander>
  );
}
