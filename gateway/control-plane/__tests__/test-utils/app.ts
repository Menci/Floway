import { createControlPlaneApp } from '../../src/index.ts';
import {
  serializeUpstreamBlueprint,
  serializeUpstreamFull,
  serializeUpstreamRedacted,
} from '../../src/upstreams/serialize.ts';
import { refreshModels } from '@floway-dev/gateway-catalog';
import { createAppTestHarness } from '@floway-dev/gateway-runtime/testing';
import type { UpstreamKind, UpstreamModelConfig, UpstreamRecord } from '@floway-dev/upstream';
import { azureControlPlanePlugin } from '@floway-dev/upstream-azure-control-plane';
import { chatgptControlPlanePlugin } from '@floway-dev/upstream-chatgpt-control-plane';
import { claudeCodeControlPlanePlugin } from '@floway-dev/upstream-claude-code-control-plane';
import {
  buildCreateUpstreamBodySchema,
  createUpstreamControlPlaneRegistry,
} from '@floway-dev/upstream-control-plane';
import { clearInProcessCopilotTokenCache } from '@floway-dev/upstream-copilot';
import { copilotControlPlanePlugin } from '@floway-dev/upstream-copilot-control-plane';
import { customControlPlanePlugin } from '@floway-dev/upstream-custom-control-plane';
import { kimiCodeControlPlanePlugin } from '@floway-dev/upstream-kimi-code-control-plane';
import { ollamaControlPlanePlugin } from '@floway-dev/upstream-ollama-control-plane';
import { vertexControlPlanePlugin } from '@floway-dev/upstream-vertex-control-plane';

export * from '@floway-dev/gateway-runtime/testing';

export const TEST_UPSTREAM_PLUGINS = [
  copilotControlPlanePlugin,
  customControlPlanePlugin,
  azureControlPlanePlugin,
  vertexControlPlanePlugin,
  chatgptControlPlanePlugin,
  claudeCodeControlPlanePlugin,
  kimiCodeControlPlanePlugin,
  ollamaControlPlanePlugin,
] as const;

export const testUpstreamRegistry = createUpstreamControlPlaneRegistry(TEST_UPSTREAM_PLUGINS);
export const createUpstreamBody = buildCreateUpstreamBodySchema(TEST_UPSTREAM_PLUGINS);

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
  app: createControlPlaneApp(TEST_UPSTREAM_PLUGINS),
  onReset: clearInProcessCopilotTokenCache,
  refreshUpstreamModels: refreshModels,
});

export const { app, requestApp, requestAppWithWarmModels, setupAppTest, warmModelsForTest } = harness;
