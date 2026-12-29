import { create } from 'zustand';

import { getBootstrap, type BootstrapInfo } from '../api/bootstrap';
import type { ApiResult } from '../api/client';
import type { RuntimeInfo } from '@floway-dev/gateway-contracts';

interface BootstrapStore {
  // null = not read yet, or the deployment stored no override. Both render the
  // built-in wordmark, so the store never invents a name of its own.
  siteName: string | null;
  runtime: RuntimeInfo | null;
  setSiteName: (siteName: string | null) => void;
  load: (signal?: AbortSignal) => Promise<ApiResult<BootstrapInfo>>;
}

let pending: Promise<ApiResult<BootstrapInfo>> | null = null;

export const useBootstrapStore = create<BootstrapStore>((set, get) => {
  const commit = (result: ApiResult<BootstrapInfo>): ApiResult<BootstrapInfo> => {
    if (!result.error) {
      set({
        siteName: result.data.site_name,
        runtime: result.data.runtime,
      });
    }
    return result;
  };

  return {
    siteName: null,
    runtime: null,

    setSiteName: siteName => set({ siteName }),

    // Boot calls this without surfacing errors so a transient failure leaves the
    // built-in wordmark in place; pages that depend on `runtime` inspect the
    // returned `ApiResult` and retry while `runtime` is still null.
    load: async signal => {
      const state = get();
      if (state.runtime !== null) {
        return { data: { site_name: state.siteName, runtime: state.runtime } };
      }
      if (signal !== undefined) {
        return commit(await getBootstrap(signal));
      }
      pending ??= getBootstrap()
        .then(commit)
        .finally(() => { pending = null; });
      return await pending;
    },
  };
});
