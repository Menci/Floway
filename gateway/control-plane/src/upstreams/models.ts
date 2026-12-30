import { resolveUpstreamEditLevel } from '../access-control/upstream-edit.ts';
import { createContextPluginLease } from '../shared/plugin-lease.ts';
import { modelsCacheStatus, reshapeModelForDashboard } from './models-cache-projection.ts';
import {
  isModelsRefreshConfigurationError,
  modelsRefreshErrorMessage,
  refreshModelsExplicit,
  withModelsRefreshPluginLease,
} from '@floway-dev/gateway-catalog';
import type { PluginManager } from '@floway-dev/gateway-plugins';
import { getRepo } from '@floway-dev/gateway-repo';
import { type AuthedContext, getRuntimeLocation, userFromContext } from '@floway-dev/gateway-runtime';
import {
  UpstreamModelsUnavailableError,
  UpstreamPluginDependencyUnavailableError,
} from '@floway-dev/upstream';
import {
  upstreamErrorMessage as errorMessage,
  type UpstreamControlPlaneRegistry,
} from '@floway-dev/upstream-control-plane';

const MODEL_LISTING_FAILURE_CODE = 'upstream_model_listing_failed';

const malformedConfigResponse = (error: unknown): boolean =>
  error instanceof Error && /Malformed .* upstream config/.test(error.message);

export const createFetchSavedModels = (
  registry: UpstreamControlPlaneRegistry,
  pluginManager: PluginManager,
) =>
  async (c: AuthedContext<'/:id/list-models'>) => {
    const id = c.req.param('id');
    if (await resolveUpstreamEditLevel(userFromContext(c), id) === 'off') {
      return c.json({ error: 'Upstream not found' }, 404);
    }
    const repo = getRepo();
    const record = await repo.upstreams.getById(id);
    if (record === null) return c.json({ error: 'Upstream not found' }, 404);
    return await withModelsRefreshPluginLease(
      record,
      createContextPluginLease(pluginManager, c),
      async () => {
        if (registry.find(record.kind) === undefined) {
          return c.json({ error: `Plugin for upstream kind "${record.kind}" is unavailable` }, 409);
        }
        const target = { upstreamId: record.id, version: record.version };
        const runtimeLocation = getRuntimeLocation(c.req.raw);

        try {
          const result = await refreshModelsExplicit(target, runtimeLocation, { signal: c.req.raw.signal });
          if (result.kind !== 'discovered' || result.publication === 'lost-race') {
            return c.json({ error: 'Upstream changed during models refresh' }, 409);
          }
          const [refreshed, counts] = await Promise.all([
            repo.upstreams.getById(id),
            repo.upstreamModels.countActiveByUpstream([id]),
          ]);
          if (refreshed?.version !== result.version) {
            return c.json({ error: 'Upstream changed during models refresh' }, 409);
          }
          const data = result.entries
            .filter(entry => entry.source === 'auto')
            .map(entry => reshapeModelForDashboard(entry.model));
          return c.json({ kind: record.kind, data, modelsCache: modelsCacheStatus(registry, refreshed, counts.get(id) ?? null) });
        } catch (e) {
          if (
            !(e instanceof UpstreamModelsUnavailableError)
            && !(e instanceof UpstreamPluginDependencyUnavailableError)
            && !isModelsRefreshConfigurationError(e)
            && !malformedConfigResponse(e)
          ) throw e;
          const [afterFailure, counts] = await Promise.all([
            repo.upstreams.getById(id),
            repo.upstreamModels.countActiveByUpstream([id]),
          ]);
          if (afterFailure === null || afterFailure.version !== target.version) {
            return c.json({ error: 'Upstream changed during models refresh' }, 409);
          }
          if (e instanceof UpstreamPluginDependencyUnavailableError) {
            return c.json({
              error: errorMessage(e),
              modelsCache: modelsCacheStatus(registry, afterFailure, counts.get(id) ?? null),
            }, 409);
          }
          if (e instanceof UpstreamModelsUnavailableError) {
            return c.json({
              error: { message: modelsRefreshErrorMessage(e), type: 'api_error', code: MODEL_LISTING_FAILURE_CODE, upstreamResponse: e.displayResponse },
              modelsCache: modelsCacheStatus(registry, afterFailure, counts.get(id) ?? null),
            }, 502);
          }
          return c.json({ error: errorMessage(e), modelsCache: modelsCacheStatus(registry, afterFailure, counts.get(id) ?? null) }, 400);
        }
      },
    );
  };
