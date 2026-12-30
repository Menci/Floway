import { useMemo, useState } from 'react';
import type { ReactNode } from 'react';

import { Combobox } from './fluent-form-controls';
import { Option } from '@floway-dev/web-winui';

export interface MultiselectOption {
  value: string;
  label: string;
}

const sameValues = (left: readonly string[], right: readonly string[]) => {
  if (left.length !== right.length) return false;
  const rightSet = new Set(right);
  return rightSet.size === right.length && left.every(entry => rightSet.has(entry));
};

// Values and visible labels stay separate so an id can display and search by a
// human-readable name. The query and option list exist only while the popup is
// open; every selection and freeform entry passes through the same normalization.
export function MultiselectCombobox({
  ariaLabel,
  className,
  clearLabel,
  closedLabel = '',
  disabled = false,
  freeform = false,
  normalizeValue = entry => entry,
  onChange,
  options,
  placeholder,
  readOnly,
  renderOption,
  value,
}: {
  ariaLabel?: string | undefined;
  className?: string | undefined;
  clearLabel?: string | undefined;
  closedLabel?: string | undefined;
  disabled?: boolean | undefined;
  freeform?: boolean | undefined;
  normalizeValue?: ((entry: string) => string) | undefined;
  onChange: (value: string[]) => void;
  options: readonly MultiselectOption[];
  placeholder: string;
  readOnly?: boolean | undefined;
  renderOption?: ((option: MultiselectOption) => ReactNode) | undefined;
  value: readonly string[];
}) {
  // Keep value-only options until close. Removing the active row on deselect
  // would move Fluent's focus (and the scroll position) to the first option.
  const [openValues, setOpenValues] = useState<readonly string[] | null>(null);
  const open = openValues !== null;
  const [query, setQuery] = useState('');
  const needle = open ? query.trim().toLowerCase() : '';
  const visible = useMemo(() => {
    if (!open) return [];
    const optionValues = new Set(options.map(option => option.value));
    const completeOptions = [
      ...options,
      ...[...new Set([...openValues, ...value])].filter(entry => !optionValues.has(entry)).map(entry => ({ value: entry, label: entry })),
    ];
    return needle === ''
      ? completeOptions
      : completeOptions.filter(option => option.label.toLowerCase().includes(needle) || option.value.toLowerCase().includes(needle));
  }, [needle, open, openValues, options, value]);

  const commit = (next: readonly string[]) => {
    if (disabled || readOnly) return;
    const normalized = [...new Set(next.map(normalizeValue).filter(Boolean))];
    if (open && normalized.length < value.length) setOpenValues([...new Set([...openValues, ...value])]);
    if (!sameValues(normalized, value)) onChange(normalized);
    setQuery('');
  };

  return <Combobox
    aria-label={ariaLabel}
    className={className}
    // A pending refresh must not blur the input while its list is still open.
    disabled={disabled && !open}
    freeform={freeform}
    multiselect
    onChange={event => setQuery(event.target.value)}
    onKeyDown={freeform ? event => {
      if (event.key !== 'Enter' || query.trim() === '') return;
      event.preventDefault();
      commit([...value, query]);
    } : undefined}
    onOpenChange={(_, data) => { setOpenValues(data.open ? [] : null); setQuery(''); }}
    onOptionSelect={(_, data) => commit(data.optionValue === '' ? [] : data.selectedOptions)}
    placeholder={placeholder}
    readOnly={(disabled && open) || readOnly}
    selectedOptions={clearLabel && value.length === 0 ? [''] : [...value]}
    value={open ? query : closedLabel}
  >
    {open && clearLabel && needle === '' && <Option text={clearLabel} value="">{clearLabel}</Option>}
    {open && visible.map(option => <Option key={option.value} text={option.label} value={option.value}>
      {renderOption ? renderOption(option) : option.label}
    </Option>)}
  </Combobox>;
}

export const valuesAsOptions = (values: readonly string[]): MultiselectOption[] =>
  values.map(value => ({ value, label: value }));
