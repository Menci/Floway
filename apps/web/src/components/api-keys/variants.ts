import { create } from 'zustand';

import type { SubpageHeaderMode, SubpageTransitionStyle } from '../ui/subpage-shell';

export type ListSwitchStyle = 'compact' | 'labeled';
export type NewItemStyle = 'detailed' | 'compact' | 'accent';
export type EmptyStateStyle = 'centered' | 'inline';
export type EditActionsStyle = 'unified-links' | 'semantic-button';
export type EditGroupingStyle = 'grouped' | 'flat';

export interface ApiKeysVariantConfig {
  transitionStyle: SubpageTransitionStyle;
  headerMode: SubpageHeaderMode;
  listSwitchStyle: ListSwitchStyle;
  newItemStyle: NewItemStyle;
  emptyStateStyle: EmptyStateStyle;
  editActionsStyle: EditActionsStyle;
  editGrouping: EditGroupingStyle;
  simulateEmpty: boolean;
}

export interface ApiKeysVariantPreset {
  id: string;
  label: string;
  summary: string;
  config: Omit<ApiKeysVariantConfig, 'simulateEmpty'>;
}

export const API_KEYS_VARIANT_PRESETS: readonly ApiKeysVariantPreset[] = [
  {
    id: 'win11-settings',
    label: 'Win11 Settings',
    summary: 'DrillIn · Pinned header · Compact switch · Unified link cards',
    config: {
      transitionStyle: 'drill',
      headerMode: 'pinned',
      listSwitchStyle: 'compact',
      newItemStyle: 'detailed',
      emptyStateStyle: 'centered',
      editActionsStyle: 'unified-links',
      editGrouping: 'grouped',
    },
  },
  {
    id: 'win11-dense',
    label: 'Win11 Compact',
    summary: 'DrillIn · Pinned header · On/Off readout · Delete button card',
    config: {
      transitionStyle: 'drill',
      headerMode: 'pinned',
      listSwitchStyle: 'labeled',
      newItemStyle: 'compact',
      emptyStateStyle: 'inline',
      editActionsStyle: 'semantic-button',
      editGrouping: 'flat',
    },
  },
  {
    id: 'slide-horizontal',
    label: 'Horizontal Slide',
    summary: 'Slide FromRight · Accent create row · Open icon + Delete button',
    config: {
      transitionStyle: 'slide',
      headerMode: 'pinned',
      listSwitchStyle: 'compact',
      newItemStyle: 'accent',
      emptyStateStyle: 'centered',
      editActionsStyle: 'semantic-button',
      editGrouping: 'grouped',
    },
  },
  {
    id: 'cmdpal-entrance',
    label: 'CmdPal Entrance',
    summary: 'Entrance 140px · Scrolling header · Flat cards',
    config: {
      transitionStyle: 'entrance',
      headerMode: 'scrolling',
      listSwitchStyle: 'labeled',
      newItemStyle: 'compact',
      emptyStateStyle: 'inline',
      editActionsStyle: 'unified-links',
      editGrouping: 'flat',
    },
  },
];

const STORAGE_KEY = 'floway:api-keys-variants';

const DEFAULT_CONFIG: ApiKeysVariantConfig = {
  ...API_KEYS_VARIANT_PRESETS[0]!.config,
  simulateEmpty: false,
};

const loadStoredConfig = (): ApiKeysVariantConfig => {
  if (typeof window === 'undefined') return DEFAULT_CONFIG;
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_CONFIG;
    const parsed = JSON.parse(raw) as Partial<ApiKeysVariantConfig>;
    return { ...DEFAULT_CONFIG, ...parsed };
  } catch {
    return DEFAULT_CONFIG;
  }
};

const saveConfig = (config: ApiKeysVariantConfig) => {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(config));
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
};

interface ApiKeysVariantsStore extends ApiKeysVariantConfig {
  patch: (partial: Partial<ApiKeysVariantConfig>) => void;
  applyPreset: (preset: ApiKeysVariantPreset) => void;
  reset: () => void;
}

const pickConfig = (state: ApiKeysVariantConfig): ApiKeysVariantConfig => ({
  transitionStyle: state.transitionStyle,
  headerMode: state.headerMode,
  listSwitchStyle: state.listSwitchStyle,
  newItemStyle: state.newItemStyle,
  emptyStateStyle: state.emptyStateStyle,
  editActionsStyle: state.editActionsStyle,
  editGrouping: state.editGrouping,
  simulateEmpty: state.simulateEmpty,
});

export const useApiKeysVariants = create<ApiKeysVariantsStore>(set => ({
  ...loadStoredConfig(),
  patch: partial => set(state => {
    const next = { ...pickConfig(state), ...partial };
    saveConfig(next);
    return next;
  }),
  applyPreset: preset => set(state => {
    const next = { ...pickConfig(state), ...preset.config };
    saveConfig(next);
    return next;
  }),
  reset: () => set(() => {
    saveConfig(DEFAULT_CONFIG);
    return DEFAULT_CONFIG;
  }),
}));

export const activePresetId = (config: ApiKeysVariantConfig): string | null =>
  API_KEYS_VARIANT_PRESETS.find(preset =>
    preset.config.transitionStyle === config.transitionStyle
    && preset.config.headerMode === config.headerMode
    && preset.config.listSwitchStyle === config.listSwitchStyle
    && preset.config.newItemStyle === config.newItemStyle
    && preset.config.emptyStateStyle === config.emptyStateStyle
    && preset.config.editActionsStyle === config.editActionsStyle
    && preset.config.editGrouping === config.editGrouping)?.id ?? null;
