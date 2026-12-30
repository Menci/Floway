import { ChevronDown12Regular } from '@fluentui/react-icons';
import { useState, type ReactNode } from 'react';

import { listboxPositioning, listboxRenderer, type ListboxRenderFunction } from './fluent-form-controls';
import {
  TagPicker,
  TagPickerControl,
  TagPickerGroup,
  TagPickerInput,
  TagPickerList,
  TagPickerOption,
} from '@floway-dev/web-winui';

export interface TagComboboxOption { value: string; label: string }

export function TagCombobox({ disabled, emptyMessage, label, onChange, options, placeholder, renderOption, renderTag, renderUnknownTag, value }: {
  disabled?: boolean | undefined;
  emptyMessage: string;
  label: string;
  onChange: (value: string[]) => void;
  options: TagComboboxOption[];
  placeholder: string;
  renderOption: (option: TagComboboxOption) => ReactNode;
  renderTag: (option: TagComboboxOption) => ReactNode;
  renderUnknownTag?: ((value: string) => ReactNode) | undefined;
  value: string[];
}) {
  const [query, setQuery] = useState('');
  const needle = query.trim().toLowerCase();
  const visible = options.filter(option => !value.includes(option.value) && option.label.toLowerCase().includes(needle));
  const renderList: ListboxRenderFunction = (Component, props) => listboxRenderer(false, emptyMessage)(Component, {
    ...props,
    children: visible.map(option => <TagPickerOption key={option.value} text={option.label} value={option.value}>{renderOption(option)}</TagPickerOption>),
  });
  return <TagPicker
    disabled={disabled}
    onOpenChange={(_, data) => { if (!data.open) setQuery(''); }}
    onOptionSelect={(_, data) => { onChange(data.selectedOptions); setQuery(''); }}
    positioning={listboxPositioning()}
    selectedOptions={value}
  >
    <TagPickerControl expandIcon={<ChevronDown12Regular />}>
      <TagPickerGroup aria-label={label}>
        {value.map(id => {
          const option = options.find(item => item.value === id);
          return option ? renderTag(option) : renderUnknownTag?.(id);
        })}
      </TagPickerGroup>
      <TagPickerInput aria-label={label} autoComplete="off" data-query-empty={query.length === 0} onChange={event => setQuery(event.target.value)} placeholder={value.length === 0 ? placeholder : undefined} spellCheck={false} value={query} />
    </TagPickerControl>
    <TagPickerList>{renderList}</TagPickerList>
  </TagPicker>;
}
