import { useState } from 'react';

import { Button, Text } from '@floway-dev/web-winui';

export type PasskeysPreviewMode = 'live' | 'ready' | 'unconfigured';
export type PasskeysAddRowVariant = 'A' | 'B' | 'C';
export type PasskeysMetadataColorVariant = 'unified-fg2' | 'split-fg2-fg3';
export type PasskeysUnavailableListVariant = 'keep-list' | 'warning-only';

export interface PasskeysPreviewOptions {
  mode: PasskeysPreviewMode;
  addRow: PasskeysAddRowVariant;
  metadataColor: PasskeysMetadataColorVariant;
  unavailableList: PasskeysUnavailableListVariant;
}

const DEFAULT_OPTIONS: PasskeysPreviewOptions = {
  mode: 'live',
  addRow: 'A',
  metadataColor: 'unified-fg2',
  unavailableList: 'keep-list',
};

export function usePasskeysPreviewOptions() {
  const [options, setOptions] = useState<PasskeysPreviewOptions>(DEFAULT_OPTIONS);
  const [revealCounter, setRevealCounter] = useState(0);

  const update = (patch: Partial<PasskeysPreviewOptions>, reveal = false) => {
    setOptions(current => ({ ...current, ...patch }));
    if (reveal) setRevealCounter(n => n + 1);
  };

  return { options, revealCounter, update };
}

function OptionGroup<T extends string>({
  label,
  value,
  items,
  onSelect,
}: {
  label: string;
  value: T;
  items: readonly { value: T; label: string }[];
  onSelect: (next: T) => void;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <Text className="text-fui-fg2" size={200}>{label}</Text>
      <div className="flex flex-wrap items-center gap-1">
        {items.map(item => (
          <Button
            appearance={value === item.value ? 'primary' : 'secondary'}
            key={item.value}
            onClick={() => onSelect(item.value)}
            size="small"
            type="button"
          >
            {item.label}
          </Button>
        ))}
      </div>
    </div>
  );
}

// Temporary local review bar for comparing Passkeys UI variants side-by-side.
export function PasskeysPreviewBar({
  isLiveUnavailable,
  options,
  onUpdate,
}: {
  isLiveUnavailable: boolean;
  options: PasskeysPreviewOptions;
  onUpdate: (patch: Partial<PasskeysPreviewOptions>, reveal?: boolean) => void;
}) {
  const [minimized, setMinimized] = useState(false);

  return (
    <aside
      aria-label="Passkeys UI preview options"
      className="fixed top-4 right-4 z-50 w-[min(360px,calc(100vw-32px))] rounded-[var(--winui-overlay-corner-radius)] border border-solid border-[var(--winui-surface-stroke-flyout)] bg-[var(--winui-solid-background-fill-quarternary)] p-3 shadow-[0_8px_16px_rgba(0,0,0,0.14)]"
    >
      <div className="flex items-center justify-between gap-2">
        <Text size={200} weight="semibold">Passkeys UI 选项预览</Text>
        <Button
          appearance="subtle"
          onClick={() => setMinimized(v => !v)}
          size="small"
          type="button"
        >
          {minimized ? '展开' : '收起'}
        </Button>
      </div>

      {!minimized && (
        <div className="mt-2.5 grid gap-2">
          <OptionGroup
            items={[
              { value: 'live', label: 'Live' },
              { value: 'ready', label: 'Ready' },
              { value: 'unconfigured', label: 'No URL' },
            ]}
            label="预览状态"
            onSelect={mode => onUpdate({ mode }, mode !== 'live')}
            value={options.mode}
          />
          <OptionGroup
            items={[
              { value: 'A', label: 'A (右 Add)' },
              { value: 'B', label: 'B (左按钮)' },
              { value: 'C', label: 'C (现行)' },
            ]}
            label="添加子行"
            onSelect={addRow => onUpdate({
              addRow,
              ...(options.mode === 'unconfigured' || (options.mode === 'live' && isLiveUnavailable) ? { mode: 'ready' } : {}),
            }, true)}
            value={options.addRow}
          />
          <OptionGroup
            items={[
              { value: 'unified-fg2', label: '统一 fg2' },
              { value: 'split-fg2-fg3', label: '现行 fg2+fg3' },
            ]}
            label="时间行颜色"
            onSelect={metadataColor => onUpdate({ metadataColor }, true)}
            value={options.metadataColor}
          />
          <OptionGroup
            items={[
              { value: 'keep-list', label: '保留列表' },
              { value: 'warning-only', label: '仅警告条' },
            ]}
            label="不可用展开"
            onSelect={unavailableList => onUpdate({
              unavailableList,
              ...(options.mode === 'ready' || (options.mode === 'live' && !isLiveUnavailable) ? { mode: 'unconfigured' } : {}),
            }, true)}
            value={options.unavailableList}
          />
        </div>
      )}
    </aside>
  );
}
