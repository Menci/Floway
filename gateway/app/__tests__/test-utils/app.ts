import { createApp } from '../../src/app.ts';
import { refreshModels } from '@floway-dev/gateway-catalog';
import { createAppTestHarness } from '@floway-dev/gateway-runtime/testing';
import { clearInProcessCopilotTokenCache } from '@floway-dev/upstream-copilot';

export * from '@floway-dev/gateway-runtime/testing';

const harness = createAppTestHarness({
  app: createApp(),
  onReset: clearInProcessCopilotTokenCache,
  refreshUpstreamModels: refreshModels,
});

export const { app, requestApp, requestAppWithWarmModels, setupAppTest, warmModelsForTest } = harness;
