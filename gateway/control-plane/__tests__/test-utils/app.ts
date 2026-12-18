import { createControlPlaneApp } from '../../src/index.ts';
import {
  serializeUpstreamBlueprint,
  serializeUpstreamFull,
  serializeUpstreamRedacted,
} from '../../src/upstreams/serialize.ts';
import { refreshModels } from '@floway-dev/gateway-catalog';
import { getPluginManager } from '@floway-dev/gateway-plugins';
import { createAppTestHarness } from '@floway-dev/gateway-runtime/testing';
import type { UpstreamKind, UpstreamModelConfig, UpstreamRecord } from '@floway-dev/upstream';
import { installMockUpstreamRegistrations } from '@floway-dev/upstream/testing';
import {
  buildCreateUpstreamBodySchema,
  createUpstreamControlPlaneRegistry,
} from '@floway-dev/upstream-control-plane';
import { createMockControlPlaneRegistrations } from '@floway-dev/upstream-control-plane/testing';

export * from '@floway-dev/gateway-runtime/testing';

const TEST_UPSTREAM_REGISTRATIONS = createMockControlPlaneRegistrations();

export const testUpstreamRegistry = createUpstreamControlPlaneRegistry(TEST_UPSTREAM_REGISTRATIONS);
export const createUpstreamBody = buildCreateUpstreamBodySchema(TEST_UPSTREAM_REGISTRATIONS);

export const installTestUpstreamRegistrations = () =>
  installMockUpstreamRegistrations(TEST_UPSTREAM_REGISTRATIONS.map(registration => registration.runtime));

export const upstreamRecordToJson = (
  upstream: UpstreamRecord,
  manualModels: readonly UpstreamModelConfig[] = [],
) => serializeUpstreamRedacted(testUpstreamRegistry, upstream, manualModels);

export const upstreamRecordToFullJson = (
  upstream: UpstreamRecord,
  manualModels: readonly UpstreamModelConfig[] = [],
) => serializeUpstreamFull(testUpstreamRegistry, upstream, manualModels);

export const blueprintUpstreamRecord = (kind: UpstreamKind) =>
  serializeUpstreamBlueprint(testUpstreamRegistry, kind);

const harness = createAppTestHarness({
  app: createControlPlaneApp(TEST_UPSTREAM_REGISTRATIONS),
  installDefaultMocks: false,
  onReset: () => {
    getPluginManager().resetForTesting();
    installTestUpstreamRegistrations();
  },
  refreshUpstreamModels: refreshModels,
});

export const { requestApp, requestAppWithWarmModels, setupAppTest } = harness;
