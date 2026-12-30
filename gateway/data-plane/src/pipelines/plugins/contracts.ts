import type { GatewayServices } from '../common/services.ts';
import type {
  DataPlanePipelineRouteKey,
  PipelineStageAnchor,
} from '@floway-dev/gateway-plugins-shared';
import type { Step } from '@floway-dev/pipeline';

// Contravariant `ReqRead`/`ResRead` (`never`), covariant `ReqWrite`/`ResWrite`
// (`unknown`) and key unions (`string`), contravariant `SRead` (`GatewayServices`),
// and closed default `SWrite`/`SWriteKeys` (`Record<never, never>` / `never`)
// accept any `defineStep()` using at most `GatewayServices` while rejecting
// `services.provides` at compile time.
export type PluginPipelineStep = Step<
  never,
  unknown,
  string,
  never,
  unknown,
  string,
  GatewayServices
>;

// Contravariant-open / covariant-empty Step shape accepted by closed-Space
// `compose()` calls whose services include `GatewayServices`. Only `compiled.ts`
// constructs these from registered plugin stages that will be verified by
// `compose()` and `compile()`.
export type RouteSplicedStep = Step<
  unknown,
  never,
  never,
  unknown,
  never,
  never,
  GatewayServices
>;

export interface RoutePluginAnchors {
  readonly beforeReadBody: readonly RouteSplicedStep[];
  readonly afterParse: readonly RouteSplicedStep[];
  readonly afterRouting: readonly RouteSplicedStep[];
  readonly perAttempt: readonly RouteSplicedStep[];
}

export const EMPTY_ROUTE_PLUGIN_ANCHORS: RoutePluginAnchors = Object.freeze({
  beforeReadBody: Object.freeze([]),
  afterParse: Object.freeze([]),
  afterRouting: Object.freeze([]),
  perAttempt: Object.freeze([]),
});

export const toRouteSplicedSteps = (
  steps: readonly PluginPipelineStep[],
): readonly RouteSplicedStep[] => steps as unknown as readonly RouteSplicedStep[];

export interface RegisteredPluginPipelineStage {
  readonly id: string;
  readonly anchor: PipelineStageAnchor;
  readonly routes?: readonly DataPlanePipelineRouteKey[];
  readonly order: number;
  readonly step: PluginPipelineStep;
}

export interface PipelineStageSnapshot {
  getStagesFor(
    routeKey: DataPlanePipelineRouteKey,
    anchor: PipelineStageAnchor,
  ): readonly RegisteredPluginPipelineStage[];
}
