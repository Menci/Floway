import { composeFor } from './compose.ts';
import type { Compose } from './compose.ts';
import { EMPTY_HANDLES, parseSpaceHandles } from './facts.ts';
import type { FactSpaceOptions, HandleTreeMap, SpaceHandles } from './facts.ts';
import { createSpaceLineage, registerFactSpace } from './space.ts';
import type { FactSpaceRef, SpaceLineage } from './space.ts';
import { defineStageFor } from './stage.ts';
import type { DefineStage } from './stage.ts';

export { asEntry } from './compose.ts';
export type { ComposedPipeline, Entry, Pipeline } from './compose.ts';
export { optional, required } from './declarations.ts';
export type { FactSlot, OptionalSlot, RequiredSlot } from './declarations.ts';
export type { FactSpaceOptions, HandleTreeMap };
export { createHostScope } from './run.ts';
export { secret } from './secret.ts';
export type { Secret } from './secret.ts';
export type {
  AbortHandle,
  HostScope,
  HostScopeOptions,
  ProducerScope,
  RootHostScope,
  RunCallOptions,
  Stage,
  StageScope,
  WorkerScope,
} from './stage.ts';
export type { Deferred, Facts, Handle, ManagedStream, Read, Result, StreamCursor } from './values.ts';

export interface FactSpace<Rq, Rs, S = object> extends FactSpaceRef<Rq, Rs, S> {
  readonly defineStage: DefineStage<Rq, Rs, S>;
  readonly compose: Compose<Rq, Rs, S>;
  extend<
    ExtraRq extends object = object,
    ExtraRs extends object = object,
    SubS extends S = S,
  >(options?: FactSpaceOptions<Rq & ExtraRq, Rs & ExtraRs>): FactSpace<Rq & ExtraRq, Rs & ExtraRs, SubS>;
}

const createFactSpace = <
  Rq extends object,
  Rs extends object,
  S extends object = object,
>(lineage: SpaceLineage, handles: SpaceHandles): FactSpace<Rq, Rs, S> => {
  const space = Object.freeze({
    defineStage: defineStageFor<Rq, Rs, S>(lineage),
    compose: composeFor<Rq, Rs, S>(lineage, handles),
    extend: <
      ExtraRq extends object = object,
      ExtraRs extends object = object,
      SubS extends S = S,
    >(options?: FactSpaceOptions<Rq & ExtraRq, Rs & ExtraRs>) =>
      createFactSpace<Rq & ExtraRq, Rs & ExtraRs, SubS>(
        createSpaceLineage(lineage),
        parseSpaceHandles(options, handles),
      ),
  }) as FactSpace<Rq, Rs, S>;
  registerFactSpace(space, lineage);
  return space;
};

export const defineFacts = <
  Rq extends object,
  Rs extends object,
  S extends object = object,
>(options?: FactSpaceOptions<Rq, Rs>): FactSpace<Rq, Rs, S> =>
  createFactSpace<Rq, Rs, S>(createSpaceLineage(), parseSpaceHandles(options, EMPTY_HANDLES));
