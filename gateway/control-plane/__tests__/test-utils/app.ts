import '@floway-dev/upstream-azure';
import '@floway-dev/upstream-chatgpt';
import '@floway-dev/upstream-claude-code';
import '@floway-dev/upstream-custom';
import '@floway-dev/upstream-kimi-code';
import '@floway-dev/upstream-ollama';
import '@floway-dev/upstream-vertex';
import { createControlPlaneApp } from '../../src/index.ts';
import { refreshModels } from '@floway-dev/gateway-catalog';
import { createAppTestHarness } from '@floway-dev/gateway-runtime/testing';
import { clearInProcessCopilotTokenCache } from '@floway-dev/upstream-copilot';

export * from '@floway-dev/gateway-runtime/testing';

const harness = createAppTestHarness({
  app: createControlPlaneApp(),
  onReset: clearInProcessCopilotTokenCache,
  refreshUpstreamModels: refreshModels,
});

export const { app, requestApp, requestAppWithWarmModels, setupAppTest, warmModelsForTest } = harness;
