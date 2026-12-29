import { create } from 'zustand';

import { getBootstrap, type BootstrapInfo } from '../api/bootstrap';
import type { ApiResult } from '../api/client';
import type { RuntimeInfo } from '@floway-dev/gateway-contracts';

interface BootstrapStore {
  // null = not read yet, or the deployment stored no override. Both render the
  // built-in wordmark, so the store never invents a name of its own.
  siteName: string | null;
  runtime: RuntimeInfo | null;
  loaded: boolean;
  setSiteName: (siteName: string | null) => void;
  load: (init?: RequestInit) => Promise<ApiResult<BootstrapInfo>>;
}

let pending: Promise<ApiResult<BootstrapInfo>> | null = null;

export const useBootstrapStore = create<BootstrapStore>((set, get) => ({
  siteName: null,
  runtime: null,
  loaded: false,

  setSiteName: siteName => set({ siteName }),

  // Boot calls this without surfacing errors so a transient failure leaves the
  // built-in wordmark in place; pages that depend on `runtime` inspect the
  // returned `ApiResult` and retry on demand when `loaded` is still false.
  load: async init => {
    const state = get();
    if (state.loaded && state.runtime !== null) {
      return { data: { site_name: state.siteName, runtime: state.runtime } };
    }
    if (init?.signal !== undefined) {
      const result = await getBootstrap(init);
      if (!result.error) {
        set({
          siteName: result.data.site_name,
          runtime: result.data.runtime,
          loaded: true,
        });
      }
      return result;
    }
    pending ??= getBootstrap()
      .then(result => {
        if (!result.error) {
          set({
            siteName: result.data.site_name,
            runtime: result.data.runtime,
            loaded: true,
          });
        }
        return result;
      })
      .finally(() => { pending = null; });
    return await pending;
  },
}));
