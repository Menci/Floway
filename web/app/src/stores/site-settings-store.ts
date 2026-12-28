import { create } from 'zustand';

import { getSiteSettings, type SiteSettings } from '../api/site-settings';

interface SiteSettingsStore {
  // null = not read yet, or the deployment stored no override. Both render the
  // built-in wordmark, so the store never invents a name of its own.
  siteName: string | null;
  // null = not read yet, or the deployment offers no single sign-on.
  singleSignOn: SiteSettings['single_sign_on'];
  loaded: boolean;
  setSiteName: (siteName: string | null) => void;
  load: () => Promise<void>;
  refresh: () => Promise<void>;
}

let pending: Promise<void> | null = null;

export const useSiteSettingsStore = create<SiteSettingsStore>((set, get) => ({
  siteName: null,
  singleSignOn: null,
  loaded: false,

  // Only a read marks the settings loaded: a saved name says nothing about the
  // rest of them.
  setSiteName: siteName => set({ siteName }),

  // The name decorates every page, so a failed read leaves the built-in
  // wordmark in place rather than taking the app down with it — that is what a
  // deployment without an override renders anyway. The settings page reads the
  // same endpoint itself, and reports a failure before offering to write,
  // rather than treating it as an unset name.
  load: async () => {
    if (get().loaded) return;
    pending ??= get().refresh().finally(() => { pending = null; });
    await pending;
  },

  refresh: async () => {
    const result = await getSiteSettings();
    if (!result.error) set({ siteName: result.data.site_name, singleSignOn: result.data.single_sign_on, loaded: true });
  },
}));
