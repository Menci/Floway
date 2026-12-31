import type { Context } from 'hono';

import type { PluginManager } from '@floway-dev/gateway-plugins';
import type { PluginLeaseRequirements, WithPluginLease } from '@floway-dev/gateway-plugins-shared';
import { gatewayRuntimeBindingsFromContext } from '@floway-dev/gateway-runtime';

export const createContextPluginLease = (
  pluginManager: PluginManager,
  c: Context,
): WithPluginLease =>
  <T>(requirements: PluginLeaseRequirements, fn: () => Promise<T>): Promise<T> =>
    pluginManager.withPluginLease(requirements, () => gatewayRuntimeBindingsFromContext(c), fn);

export const withContextKindLease = <T>(
  pluginManager: PluginManager,
  c: Context,
  kind: string,
  fn: () => Promise<T>,
): Promise<T> =>
  createContextPluginLease(pluginManager, c)({ upstreams: [kind] }, fn);
