import { create } from 'zustand';

export type LoginPasskeyVariant = 'divider-group' | 'below-submit' | 'inline-pair';
export type AccountPasskeyVariant = 'expander' | 'dialog' | 'section';
export type AdminPasskeyVariant = 'checkbox-dialog' | 'split-dialog' | 'table-action';

interface PasskeyUiVariantState {
  login: LoginPasskeyVariant;
  account: AccountPasskeyVariant;
  admin: AdminPasskeyVariant;
  collapsed: boolean;
  setLogin: (variant: LoginPasskeyVariant) => void;
  setAccount: (variant: AccountPasskeyVariant) => void;
  setAdmin: (variant: AdminPasskeyVariant) => void;
  setCollapsed: (collapsed: boolean) => void;
}

const STORAGE_KEY = 'floway:passkey-ui-variants:v1';

interface StoredVariants {
  login?: LoginPasskeyVariant;
  account?: AccountPasskeyVariant;
  admin?: AdminPasskeyVariant;
}

const readStored = (): StoredVariants => {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    return JSON.parse(raw) as StoredVariants;
  } catch {
    return {};
  }
};

const writeStored = (state: StoredVariants): void => {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage quota / private mode failures in the preview switcher.
  }
};

const initial = readStored();

export const usePasskeyUiVariantStore = create<PasskeyUiVariantState>((set, get) => ({
  login: initial.login ?? 'divider-group',
  account: initial.account ?? 'expander',
  admin: initial.admin ?? 'checkbox-dialog',
  collapsed: false,
  setLogin: login => {
    set({ login });
    writeStored({ login, account: get().account, admin: get().admin });
  },
  setAccount: account => {
    set({ account });
    writeStored({ login: get().login, account, admin: get().admin });
  },
  setAdmin: admin => {
    set({ admin });
    writeStored({ login: get().login, account: get().account, admin });
  },
  setCollapsed: collapsed => set({ collapsed }),
}));
