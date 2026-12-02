import { COPILOT_DEFAULT_FLAGS } from './defaults.ts';
import { getCopilotModels } from './models.ts';
import { copilotPipelines } from './pipelines/index.ts';
import { runCopilotScheduledTask } from './scheduled.ts';
import type { UpstreamPlugin } from '@floway-dev/upstream';

export const copilotUpstreamPlugin: UpstreamPlugin = {
  kind: 'copilot',
  defaultFlags: COPILOT_DEFAULT_FLAGS,
  pipelines: copilotPipelines,
  getModels: getCopilotModels,
  runScheduledTask: runCopilotScheduledTask,
};
