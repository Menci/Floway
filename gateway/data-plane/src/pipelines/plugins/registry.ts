import type {
  PipelineStageSnapshot,
  RegisteredPluginPipelineStage,
} from './contracts.ts';
import type {
  DataPlanePipelineRouteKey,
  PipelineStageAnchor,
} from '@floway-dev/gateway-plugins-shared';

const compareCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const compareStages = (
  a: RegisteredPluginPipelineStage,
  b: RegisteredPluginPipelineStage,
): number => (a.order - b.order) || compareCodeUnits(a.id, b.id);

const sameRoutes = (
  left: readonly DataPlanePipelineRouteKey[] | undefined,
  right: readonly DataPlanePipelineRouteKey[] | undefined,
): boolean => {
  if (left === right) return true;
  if (left === undefined || right === undefined || left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
};

const sameStageEntry = (
  left: RegisteredPluginPipelineStage,
  right: RegisteredPluginPipelineStage,
): boolean =>
  left.anchor === right.anchor
  && left.order === right.order
  && left.step === right.step
  && sameRoutes(left.routes, right.routes);

const sameOverlay = (
  previous: ReadonlyMap<string, RegisteredPluginPipelineStage> | undefined,
  next: ReadonlyMap<string, RegisteredPluginPipelineStage>,
): boolean => {
  if (previous === undefined || previous.size !== next.size) return false;
  for (const [id, stage] of next) {
    const prev = previous.get(id);
    if (prev === undefined || !sameStageEntry(prev, stage)) return false;
  }
  return true;
};

const selectStagesFromOverlays = (
  overlays: Iterable<ReadonlyMap<string, RegisteredPluginPipelineStage>>,
  routeKey: DataPlanePipelineRouteKey,
  anchor: PipelineStageAnchor,
): readonly RegisteredPluginPipelineStage[] => {
  const matched: RegisteredPluginPipelineStage[] = [];
  for (const overlay of overlays) {
    for (const stage of overlay.values()) {
      if (stage.anchor !== anchor) continue;
      if (stage.routes !== undefined && !stage.routes.includes(routeKey)) continue;
      matched.push(stage);
    }
  }
  matched.sort(compareStages);
  return matched;
};

const toStageMap = (
  stages: readonly RegisteredPluginPipelineStage[],
): Map<string, RegisteredPluginPipelineStage> => {
  const staged = new Map<string, RegisteredPluginPipelineStage>();
  for (const stage of stages) {
    staged.set(stage.id, stage);
  }
  return staged;
};

const createSnapshot = (
  overlays: readonly ReadonlyMap<string, RegisteredPluginPipelineStage>[],
): PipelineStageSnapshot => ({
  getStagesFor: (routeKey, anchor) => selectStagesFromOverlays(overlays, routeKey, anchor),
});

const pluginOverlays = new Map<string, Map<string, RegisteredPluginPipelineStage>>();
let version = 0;

const clearPluginOverlay = (pluginId: string): boolean => {
  if (!pluginOverlays.delete(pluginId)) return false;
  version += 1;
  return true;
};

export const pipelineStageRegistry = {
  getVersion(): number {
    return version;
  },
  setPluginOverlay(pluginId: string, stages: readonly RegisteredPluginPipelineStage[]): boolean {
    if (stages.length === 0) return clearPluginOverlay(pluginId);

    const staged = toStageMap(stages);
    const previous = pluginOverlays.get(pluginId);
    if (sameOverlay(previous, staged)) return false;

    pluginOverlays.set(pluginId, staged);
    version += 1;
    return true;
  },
  clearPluginOverlay,
  snapshot(): PipelineStageSnapshot {
    return createSnapshot([...pluginOverlays.values()]);
  },
  standaloneOverlay(
    stages: readonly RegisteredPluginPipelineStage[],
  ): PipelineStageSnapshot {
    return createSnapshot([toStageMap(stages)]);
  },
  withCandidateOverlay(
    pluginId: string,
    stages: readonly RegisteredPluginPipelineStage[],
  ): PipelineStageSnapshot {
    const candidateOverlays: ReadonlyMap<string, RegisteredPluginPipelineStage>[] = [];
    for (const [otherPluginId, overlay] of pluginOverlays) {
      if (otherPluginId !== pluginId) candidateOverlays.push(overlay);
    }
    candidateOverlays.push(toStageMap(stages));
    return createSnapshot(candidateOverlays);
  },
  clearAllForTesting(): void {
    if (pluginOverlays.size === 0) return;
    pluginOverlays.clear();
    version += 1;
  },
};
