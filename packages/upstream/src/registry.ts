import type { FlagDefaults } from './flags.ts';
import type { UpstreamModelConfig } from './model-config.ts';
import type { UpstreamModel } from './model.ts';
import type { ProtocolOperationError } from './pipeline/ops.ts';
import type { UpstreamPipelineMap } from './pipeline/space.ts';
import type { UpstreamKind, UpstreamRecord, UpstreamSnapshot } from './record.ts';
import type { UpstreamRuntimeRepo } from './repo.ts';
import type { UpstreamScheduledOptions } from './scheduled.ts';
import type { Fetcher } from '@floway-dev/http';
import type { HttpHeaders } from '@floway-dev/pipeline';

export interface UpstreamGetModelsOptions {
  readonly fetcher: Fetcher;
  readonly repo: UpstreamRuntimeRepo;
  readonly manualModels?: readonly UpstreamModelConfig[];
}

// Complete upstream registration for one `UpstreamKind`: static pipeline map
// for data-plane dispatch plus management hooks (`defaultFlags`, `getModels`,
// optional `runScheduledTask`, and optional OpenAI Responses stateful egress
// capability hooks). Each `@floway-dev/upstream-*` package registers itself
// into the process-wide `upstreamRegistry` singleton on import.
export interface UpstreamRegistration {
  readonly kind: UpstreamKind;
  readonly defaultFlags: FlagDefaults;
  readonly pipelines: UpstreamPipelineMap;
  readonly getModels: (record: UpstreamRecord, options: UpstreamGetModelsOptions) => Promise<readonly UpstreamModel[]>;
  readonly projectManualModels?: (record: UpstreamRecord, manualModels: readonly UpstreamModelConfig[]) => readonly UpstreamModel[];
  readonly runScheduledTask?: (record: UpstreamRecord, options: UpstreamScheduledOptions) => Promise<void>;
  readonly supportsOpenAIResponsesPreviousResponse?: (upstream: UpstreamSnapshot, model: UpstreamModel) => boolean;
  readonly getOpenAIResponsesStateScopeHeaders?: (
    upstream: UpstreamSnapshot,
    inboundHeaders: HttpHeaders,
  ) => readonly (readonly [string, string])[];
  readonly isOpenAIResponsesPreviousResponseMismatch?: (error: ProtocolOperationError<'openaiResponses'>) => boolean;
}

export interface UpstreamRegistry {
  register(registration: UpstreamRegistration): void;
  get(kind: UpstreamKind): UpstreamRegistration;
  list(): readonly UpstreamRegistration[];
  replaceAllForTesting(next: readonly UpstreamRegistration[]): readonly UpstreamRegistration[];
}

const registrations = new Map<UpstreamKind, UpstreamRegistration>();

export const upstreamRegistry: UpstreamRegistry = {
  register(registration) {
    const existing = registrations.get(registration.kind);
    if (existing === registration) return;
    if (existing !== undefined) {
      throw new Error(`Upstream kind "${registration.kind}" is already registered in upstreamRegistry`);
    }
    registrations.set(registration.kind, registration);
  },
  get(kind) {
    const registration = registrations.get(kind);
    if (registration === undefined) {
      throw new Error(`Upstream kind "${kind}" is not registered in upstreamRegistry`);
    }
    return registration;
  },
  list() {
    return [...registrations.values()];
  },
  replaceAllForTesting(next) {
    const previous = [...registrations.values()];
    registrations.clear();
    for (const registration of next) {
      upstreamRegistry.register(registration);
    }
    return previous;
  },
};
