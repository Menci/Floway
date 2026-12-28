import { resolveUpstreamAccesses, resolveUpstreamEditLevel } from '../access-control/upstream-edit.ts';
import type { tryModelBody } from '../schemas.ts';
import {
  modelTrialKind,
  type GatewayModelCandidate,
  type ModelTrial,
  type ModelTrialKind,
} from '@floway-dev/gateway-catalog';
import type { PluginManager } from '@floway-dev/gateway-plugins';
import { getRepo } from '@floway-dev/gateway-repo';
import { type AuthedContext, type CtxWithJson, gatewayRuntimeBindingsFromContext, userFromContext } from '@floway-dev/gateway-runtime';
import { toUpstreamSnapshot } from '@floway-dev/upstream';
import type { UpstreamControlPlaneRegistry } from '@floway-dev/upstream-control-plane';
import type { ModelKind } from '@floway-dev/upstream-shared';

// Asks the upstream of `candidate` for its model on behalf of the caller. It
// belongs to the data plane, which the composition root connects.
export type TryModel = (c: AuthedContext, kind: ModelTrialKind, candidate: GatewayModelCandidate) => Promise<ModelTrial>;

// How long ago an upstream may have been asked for a model for that to count.
const REPRESENTATIVE_MS = 7 * 24 * 60 * 60 * 1000;

interface TrialModel {
  readonly id: string;
  readonly kind: ModelKind;
  readonly displayName: string | null;
  readonly enabled: boolean;
  // Null where the model cannot be tried.
  readonly trial: ModelTrialKind | null;
}

// The index of the model that stands for the whole upstream: of those that are
// enabled and cost little to try, the one that was asked most in the last days,
// a chat where none was.
const representativeIndex = (models: readonly TrialModel[], requestsOf: (modelId: string) => number): number | null => {
  let best: { readonly index: number; readonly requests: number; readonly chat: boolean } | null = null;
  for (const [index, { enabled, id, trial }] of models.entries()) {
    if (!enabled || trial === null || trial === 'image') continue;
    const requests = requestsOf(id);
    const chat = trial === 'chat';
    if (best === null || requests > best.requests || (requests === best.requests && chat && !best.chat)) {
      best = { index, requests, chat };
    }
  }
  return best?.index ?? null;
};

// The upstreams that the caller may edit, if only in part, and their models.
export const listTrialModels = async (c: AuthedContext) => {
  const repo = getRepo();
  const all = await repo.upstreams.list();
  const accesses = await resolveUpstreamAccesses(userFromContext(c), all.map(({ id }) => id));
  const upstreams = all.filter(({ id }) => accesses.get(id)!.edit !== 'off');
  const since = new Date(Date.now() - REPRESENTATIVE_MS).toISOString().slice(0, 'YYYY-MM-DDTHH'.length);
  const [modelsByUpstream, counts] = await Promise.all([
    repo.upstreamModels.listByUpstreams(upstreams.map(({ id }) => id)),
    repo.usage.countRequestsByModel(since),
  ]);
  const countsByUpstream = Map.groupBy(counts, ({ upstream }) => upstream);

  return c.json(upstreams.map(({ disabledPublicModelIds, enabled, hue, id, kind, name }) => {
    const disabled = new Set(disabledPublicModelIds);
    const models = modelsByUpstream.get(id)!.map((model): TrialModel => ({
      id: model.id,
      kind: model.kind,
      displayName: model.display_name ?? null,
      enabled: !disabled.has(model.id),
      trial: modelTrialKind(model),
    }));
    const requests = new Map(countsByUpstream.get(id)?.map(count => [count.model, count.requests]));
    return {
      id,
      name,
      kind,
      hue,
      enabled,
      models,
      representative: representativeIndex(models, modelId => requests.get(modelId) ?? 0),
    };
  }));
};

// Asks the upstream for one of its models, enabled or not. That the upstream
// fails is no failure of this route. The dashboard asks for one model at a
// time, however many it is to try.
export const createTryUpstreamModel = (
  registry: UpstreamControlPlaneRegistry,
  pluginManager: PluginManager,
  tryModel: TryModel,
) =>
  async (c: CtxWithJson<typeof tryModelBody, '/:id/trial'>) => {
    const id = c.req.param('id');
    const body = c.req.valid('json');
    if (await resolveUpstreamEditLevel(userFromContext(c), id) === 'off') {
      return c.json({ error: 'Upstream not found' }, 404);
    }
    const repo = getRepo();
    const [record, model] = await Promise.all([
      repo.upstreams.getById(id),
      repo.upstreamModels.getByKey(id, body.model, body.kind),
    ]);
    if (record === null) return c.json({ error: 'Upstream not found' }, 404);
    if (model === null) return c.json({ error: 'Model not found' }, 404);
    const kind = modelTrialKind(model);
    if (kind === null) return c.json({ error: 'This model cannot be tried' }, 400);
    return await pluginManager.withPluginLease(
      { upstreams: [record.kind] },
      () => gatewayRuntimeBindingsFromContext(c),
      async () => {
        if (registry.find(record.kind) === undefined) {
          return c.json({ error: `Plugin for upstream kind "${record.kind}" is unavailable` }, 409);
        }
        return c.json(await tryModel(c, kind, { upstream: toUpstreamSnapshot(record), model }));
      },
    );
  };
