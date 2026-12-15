import type InputMask from 'imask/esm/controls/input';
import IMask from 'imask/esm/imask';
import type { CSSProperties } from 'react';
import { useCallback, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';

import { Combobox, LISTBOX_POSITIONING } from './fluent-form-controls';
import {
  durationPartsForSeconds,
  MaskedRetention,
  type DurationUnit,
  type FormatDuration,
  type MaskedRetentionOptions,
} from './retention-mask';
import { useTranslation } from './translation';
import { fluentComponents } from '@floway-dev/web-winui';

const { Option } = fluentComponents;

type UiTFunction = ReturnType<typeof useTranslation>['t'];

const DURATION_UNIT_KEYS = {
  s: 'ui.retention.units.second',
  m: 'ui.retention.units.minute',
  h: 'ui.retention.units.hour',
  d: 'ui.retention.units.day',
} as const;

const formatRetentionDuration = (draft: string, unit: DurationUnit, t: UiTFunction): string => {
  const count = /^\d+$/.test(draft) ? Number(draft) : 2;
  return `${draft} ${t(DURATION_UNIT_KEYS[unit], { count })}`;
};

export const useFormatRetentionSeconds = (): ((seconds: number) => string) => {
  const { t } = useTranslation();
  return useCallback(
    seconds => {
      const { draft, unit } = durationPartsForSeconds(seconds);
      return formatRetentionDuration(draft, unit, t);
    },
    [t],
  );
};

export interface RetentionPreset {
  readonly seconds: number;
}

export type RetentionComboboxValue = number | 'off' | 'inherit' | 'invalid';

type RetentionInputMask = InputMask<{ mask: MaskedRetention }>;
type Choice = 'inherit' | 'off' | 'custom' | `seconds:${number}`;

const choiceFor = (value: RetentionComboboxValue, presets: readonly RetentionPreset[]): Choice => {
  if (value === 'invalid') return 'custom';
  if (value === 'inherit') return 'inherit';
  if (value === 'off') return 'off';
  return presets.some(preset => preset.seconds === value) ? `seconds:${value}` : 'custom';
};

// The row's selects take their measure from this floor -- ./settings-card.tsx
// states it on every action -- and this control holds the same one, so a column
// of rows lines up whatever the value says. A freeform value has no natural
// length: text past the measure scrolls inside the control.
const ROW_MEASURE_CLASS = '!w-[var(--floway-select-min-width,var(--winui-combo-box-min-width))]';

// The inherited label is the value the row resolves to rather than a hint, so
// it takes the fill the field gives its own text. The seam is the select
// faceplate's, which keeps WinUI's pressed and disabled placeholder steps.
const INHERITED_LABEL_STYLE = {
  '--floway-select-placeholder': 'var(--winui-text-fill-primary)',
} as CSSProperties;

type RetentionComboboxProps = {
  align?: 'start' | 'end' | undefined;
  ariaDescribedBy?: string | undefined;
  className?: string | undefined;
  defaultUnit: DurationUnit;
  disabled: boolean;
  invalid: boolean;
  label: string;
  offLabel: string;
  onChange: (value: RetentionComboboxValue) => void;
  presets: readonly RetentionPreset[];
  value: RetentionComboboxValue;
} & (
  | { inheritLabel: string; placeholder?: never }
  | { inheritLabel?: never; placeholder: string }
);

// IMask owns the text and selection while Fluent owns the options and popup.
// Keeping that bridge here gives every retention field the same editing model.
export function RetentionCombobox({
  align = 'end',
  ariaDescribedBy,
  className = ROW_MEASURE_CLASS,
  defaultUnit,
  disabled,
  inheritLabel,
  invalid,
  label,
  offLabel,
  onChange,
  placeholder,
  presets,
  value,
}: RetentionComboboxProps) {
  const { t } = useTranslation();
  const formatDuration = useCallback<FormatDuration>(
    (draft, unit) => formatRetentionDuration(draft, unit, t),
    [t],
  );
  const formatSeconds = useFormatRetentionSeconds();
  const [input, setInput] = useState<HTMLInputElement | null>(null);
  const [open, setOpen] = useState(false);
  const inputMask = useRef<RetentionInputMask | null>(null);
  const synchronizingMask = useRef(false);

  const publishMask = useEffectEvent((mask: RetentionInputMask) => {
    setOpen(false);
    onChange(mask.typedValue ?? (inheritLabel !== undefined && mask.displayValue === '' ? 'inherit' : 'invalid'));
  });

  // One instance for the input's lifetime: a rebuilt one would read the DOM
  // text back and parse it afresh, where updateOptions keeps the state behind
  // the text.
  const attachMask = useEffectEvent((element: HTMLInputElement) => {
    const mask = IMask(element, { mask: new MaskedRetention({ defaultUnit, formatDuration, offLabel }) });
    const accept = () => {
      if (!synchronizingMask.current) publishMask(mask);
    };
    const prepareInsertion = (event: InputEvent) => {
      if (!event.inputType.startsWith('insert')) return;
      const start = element.selectionStart ?? 0;
      const end = element.selectionEnd ?? start;
      if (!mask.masked.isSelectionEditable(start, end)) {
        element.setSelectionRange(0, element.value.length);
      }
      // Paste and composition can reach beforeinput without a keydown, so the
      // normalized selection must become IMask's diff baseline here as well.
      mask._saveSelection();
    };
    const closeAfterInput = () => setOpen(false);
    inputMask.current = mask;
    element.addEventListener('beforeinput', prepareInsertion, true);
    element.addEventListener('input', closeAfterInput);
    mask.on('accept', accept);
    return () => {
      element.removeEventListener('beforeinput', prepareInsertion, true);
      element.removeEventListener('input', closeAfterInput);
      mask.off('accept', accept);
      mask.destroy();
      if (inputMask.current === mask) inputMask.current = null;
    };
  });

  useLayoutEffect(() => {
    if (input === null) return;
    return attachMask(input);
  }, [input]);

  // The mask holds the text, so it is where a value arriving from outside has
  // to land. Option changes go through updateOptions, which keeps the state
  // behind the text, and a value the mask does not already show is written
  // into it. A publish hands the parent the mask's own value, so the echo
  // comes back matching and nothing is rewritten under the operator. An
  // invalid value is text they are still typing, and stays where they left it.
  useLayoutEffect(() => {
    const mask = inputMask.current;
    if (mask === null) return;
    synchronizingMask.current = true;
    try {
      mask.updateOptions({ defaultUnit, formatDuration, offLabel } satisfies Partial<MaskedRetentionOptions>);
      if (value === 'inherit') {
        if (mask.displayValue !== '') {
          mask.value = '';
          mask.history.clear();
          mask.updateControl();
        }
      } else if (value !== 'invalid' && mask.typedValue !== value) {
        mask.typedValue = value;
        mask.history.clear();
        mask.updateControl();
      }
    } finally {
      synchronizingMask.current = false;
    }
  }, [defaultUnit, formatDuration, input, offLabel, value]);

  const selectChoice = (choice: Exclude<Choice, 'custom'>) => {
    const mask = inputMask.current;
    if (mask === null) throw new Error('Retention option selected before its input mask mounted');
    setOpen(false);
    if (choice === 'inherit') {
      mask.value = '';
      return;
    }
    mask.typedValue = choice === 'off' ? 'off' : Number(choice.slice('seconds:'.length));
  };

  const choice = choiceFor(value, presets);

  return <Combobox
    aria-describedby={ariaDescribedBy}
    aria-invalid={invalid || undefined}
    aria-label={label}
    className={className}
    disabled={disabled}
    freeform
    // Fluent's input slot takes a controlled value from the combobox by
    // default; the slot's own undefined withdraws it, since React writes a
    // controlled value back over the DOM value, selection diff and undo
    // history IMask owns.
    // https://github.com/microsoft/fluentui/blob/4aa1084999a8c1ac7245724ad6c76210fe80acf6/packages/react-components/react-combobox/library/src/components/Combobox/useCombobox.tsx#L43-L74
    // https://github.com/uNmAnNeR/imaskjs/blob/a02a14b642f70b335e24789e8a187857473a21a5/packages/imask/src/controls/input.ts#L322-L360
    input={{ value: undefined }}
    listWidth="content"
    onOpenChange={(_, data) => setOpen(data.open)}
    onOptionSelect={(_, data) => data.optionValue !== undefined && selectChoice(data.optionValue as Exclude<Choice, 'custom'>)}
    open={open}
    placeholder={inheritLabel ?? placeholder}
    positioning={{ ...LISTBOX_POSITIONING, align }}
    selectedOptions={choice === 'custom' ? [] : [choice]}
    style={inheritLabel !== undefined ? INHERITED_LABEL_STYLE : undefined}
    ref={setInput}
  >
    {inheritLabel !== undefined && <Option value="inherit">{inheritLabel}</Option>}
    <Option value="off">{offLabel}</Option>
    {presets.map(preset => <Option key={preset.seconds} value={`seconds:${preset.seconds}`}>{formatSeconds(preset.seconds)}</Option>)}
  </Combobox>;
}
