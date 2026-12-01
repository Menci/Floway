import { getCopilotModels } from './catalog.ts';
import { COPILOT_DEFAULT_FLAGS } from './defaults.ts';
import { createCopilotPipelines } from './pipelines/index.ts';
import { createCopilotRuntime, type CopilotPluginOptions } from './runtime.ts';
import { runCopilotScheduledTask } from './scheduled.ts';
import type { UpstreamModule, UpstreamPlugin } from '@floway-dev/upstream';

export const createCopilotPlugin = (options: CopilotPluginOptions = {}): UpstreamPlugin => {
  const runtime = createCopilotRuntime(options);
  return Object.freeze<UpstreamPlugin>({
    kind: 'copilot',
    defaultFlags: COPILOT_DEFAULT_FLAGS,
    getModels: runtime.getModels,
    runScheduledTask: runtime.runScheduledTask,
    pipelines: createCopilotPipelines(runtime),
  });
};

export const copilotUpstreamModule: UpstreamModule = Object.freeze<UpstreamModule>({
  defaultFlags: COPILOT_DEFAULT_FLAGS,
  getModels: (record, fetcher, manualModels) => getCopilotModels(record, fetcher, manualModels),
  runScheduledTask: (record, options) => runCopilotScheduledTask(record, options),
});
