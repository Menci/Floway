import { ArrowResetRegular, ChevronDown16Regular, Options16Regular } from '@fluentui/react-icons';
import { useState } from 'react';

import {
  activePresetId,
  API_KEYS_VARIANT_PRESETS,
  useApiKeysVariants,
  type ApiKeysVariantConfig,
} from './variants';
import { fluentComponents } from '../../fluent';
import { Switch } from '../ui/fluent-form-controls';

const { Button, Divider, Text, makeStyles, mergeClasses, shorthands } = fluentComponents;

const useStyles = makeStyles({
  host: {
    bottom: '16px',
    maxWidth: 'calc(100vw - 32px)',
    position: 'fixed',
    right: '16px',
    zIndex: 9000,
  },
  pill: {
    backdropFilter: 'blur(20px)',
    backgroundColor: 'rgba(var(--winui-acrylic-in-app-fill-default-rgb), 0.92)',
    borderRadius: '999px',
    ...shorthands.border('1px', 'solid', 'var(--winui-surface-stroke-flyout)'),
    boxShadow: '0 8px 16px rgba(0, 0, 0, 0.14)',
  },
  panel: {
    backdropFilter: 'blur(24px)',
    backgroundColor: 'rgba(var(--winui-acrylic-in-app-fill-default-rgb), 0.94)',
    borderRadius: 'var(--winui-overlay-corner-radius)',
    ...shorthands.border('1px', 'solid', 'var(--winui-surface-stroke-flyout)'),
    boxShadow: '0 8px 24px rgba(0, 0, 0, 0.18)',
    display: 'grid',
    gap: '10px',
    maxHeight: 'min(80vh, 620px)',
    overflowY: 'auto',
    padding: '12px 14px',
    width: '348px',
    maxWidth: 'calc(100vw - 32px)',
  },
  group: {
    display: 'grid',
    gap: '4px',
  },
  chips: {
    display: 'flex',
    flexWrap: 'wrap',
    gap: '4px',
  },
  chip: {
    backgroundColor: 'var(--winui-control-fill-default)',
    ...shorthands.border('1px', 'solid', 'var(--winui-control-stroke-default)'),
    borderRadius: 'var(--winui-control-corner-radius)',
    color: 'var(--winui-text-fill-primary)',
    cursor: 'pointer',
    fontSize: '12px',
    lineHeight: '16px',
    padding: '4px 8px',
    textAlign: 'start',
    transitionDuration: 'var(--winui-control-faster-animation-duration)',
    transitionProperty: 'background-color, border-color, color',
    '&:hover': {
      backgroundColor: 'var(--winui-control-fill-secondary)',
    },
  },
  chipActive: {
    backgroundColor: 'var(--winui-accent-fill-default)',
    ...shorthands.borderColor('var(--winui-accent-fill-default)'),
    color: 'var(--winui-text-on-accent-fill-primary)',
    '&:hover': {
      backgroundColor: 'var(--winui-accent-fill-secondary)',
    },
  },
});

function OptionGroup<T extends string>({
  label,
  onChange,
  options,
  value,
}: {
  label: string;
  onChange: (next: T) => void;
  options: ReadonlyArray<{ value: T; label: string }>;
  value: T;
}) {
  const styles = useStyles();
  return <div className={styles.group}>
    <Text size={200} weight="semibold" className="text-fui-fg2">{label}</Text>
    <div className={styles.chips}>
      {options.map(option => (
        <button
          aria-pressed={option.value === value}
          className={mergeClasses('winui-focus-rect', styles.chip, option.value === value && styles.chipActive)}
          key={option.value}
          onClick={() => onChange(option.value)}
          type="button"
        >
          {option.label}
        </button>
      ))}
    </div>
  </div>;
}

export function ApiKeysVariantSwitcher() {
  const styles = useStyles();
  const [open, setOpen] = useState(true);
  const store = useApiKeysVariants();
  const currentPreset = activePresetId(store);
  const patch = (partial: Partial<ApiKeysVariantConfig>) => store.patch(partial);

  return <aside aria-label="Variant switcher" className={styles.host}>
    {!open
      ? <div className={styles.pill}>
          <Button
            appearance="subtle"
            icon={<Options16Regular />}
            onClick={() => setOpen(true)}
            size="small"
          >
            Variants
          </Button>
        </div>
      : <div className={styles.panel}>
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <Options16Regular aria-hidden />
              <Text size={300} weight="semibold">UI Variants</Text>
            </div>
            <div className="flex items-center gap-1">
              <Button
                appearance="subtle"
                aria-label="Reset variants"
                icon={<ArrowResetRegular />}
                onClick={store.reset}
                size="small"
              />
              <Button
                appearance="subtle"
                aria-label="Collapse variant switcher"
                icon={<ChevronDown16Regular />}
                onClick={() => setOpen(false)}
                size="small"
              />
            </div>
          </div>

          <div className={styles.group}>
            <Text size={200} weight="semibold" className="text-fui-fg2">Presets</Text>
            <div className={styles.chips}>
              {API_KEYS_VARIANT_PRESETS.map(preset => (
                <button
                  aria-pressed={currentPreset === preset.id}
                  className={mergeClasses('winui-focus-rect', styles.chip, currentPreset === preset.id && styles.chipActive)}
                  key={preset.id}
                  onClick={() => store.applyPreset(preset)}
                  title={preset.summary}
                  type="button"
                >
                  {preset.label}
                </button>
              ))}
            </div>
          </div>

          <Divider />

          <OptionGroup
            label="Subpage transition"
            onChange={transitionStyle => patch({ transitionStyle })}
            options={[
              { value: 'drill', label: 'DrillIn (Win11 Settings)' },
              { value: 'slide', label: 'Slide (Horizontal)' },
              { value: 'entrance', label: 'Entrance (140px up)' },
            ]}
            value={store.transitionStyle}
          />

          <OptionGroup
            label="Breadcrumb header"
            onChange={headerMode => patch({ headerMode })}
            options={[
              { value: 'pinned', label: 'Pinned above scroll' },
              { value: 'scrolling', label: 'Scrolls with page' },
            ]}
            value={store.headerMode}
          />

          <OptionGroup
            label="List switch"
            onChange={listSwitchStyle => patch({ listSwitchStyle })}
            options={[
              { value: 'compact', label: 'Switch only' },
              { value: 'labeled', label: 'On/Off + Switch' },
            ]}
            value={store.listSwitchStyle}
          />

          <OptionGroup
            label="New API key item"
            onChange={newItemStyle => patch({ newItemStyle })}
            options={[
              { value: 'detailed', label: 'Title + hint' },
              { value: 'compact', label: 'Single line' },
              { value: 'accent', label: 'Accent + icon' },
            ]}
            value={store.newItemStyle}
          />

          <OptionGroup
            label="Edit action cards"
            onChange={editActionsStyle => patch({ editActionsStyle })}
            options={[
              { value: 'unified-links', label: 'All link cards (>)' },
              { value: 'semantic-button', label: 'Open icon + Delete btn' },
            ]}
            value={store.editActionsStyle}
          />

          <OptionGroup
            label="Edit page layout"
            onChange={editGrouping => patch({ editGrouping })}
            options={[
              { value: 'grouped', label: 'Section headings' },
              { value: 'flat', label: 'Flat stack' },
            ]}
            value={store.editGrouping}
          />

          <OptionGroup
            label="Empty list style"
            onChange={emptyStateStyle => patch({ emptyStateStyle })}
            options={[
              { value: 'centered', label: 'Centered two-line' },
              { value: 'inline', label: 'Left-aligned inline' },
            ]}
            value={store.emptyStateStyle}
          />

          <div className="flex items-center justify-between gap-2 pt-0.5">
            <Text size={200} className="text-fui-fg2">Preview empty list</Text>
            <Switch
              aria-label="Preview empty list"
              checked={store.simulateEmpty}
              onChange={(_, data) => patch({ simulateEmpty: data.checked })}
            />
          </div>
        </div>}
  </aside>;
}
