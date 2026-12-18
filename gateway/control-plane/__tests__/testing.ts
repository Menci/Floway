import { getPluginManager } from '@floway-dev/gateway-plugins';

export { saveUpstream } from '../src/shared/save-upstreams.ts';

export const resetControlPlanePluginsForTesting = (): void => {
  getPluginManager().resetForTesting();
};
