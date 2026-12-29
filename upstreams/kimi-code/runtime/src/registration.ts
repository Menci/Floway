import { KIMI_CODE_DEFAULT_OPTIONS } from './defaults.ts';
import { getKimiCodeModels } from './models.ts';
import { kimiCodePipelines } from './pipelines/index.ts';
import { runKimiCodeScheduledTask } from './probe.ts';
import type { UpstreamRegistration } from '@floway-dev/upstream';
import { readKimiCodeUpstreamState, readKimiCodeUsage, resolveUpstreamMetricDisplay } from '@floway-dev/upstream-kimi-code-shared';

export const kimiCodeUpstreamRegistration: UpstreamRegistration = {
  kind: 'kimi-code',
  defaultOptions: KIMI_CODE_DEFAULT_OPTIONS,
  catalogMode: 'remote',
  resolveUpstreamMetricDisplay,
  readUpstreamMetricResetAt(record, { name, labels }) {
    if (name !== 'quota.used_percent') return null;
    const snapshot = readKimiCodeUpstreamState(record.state).usageProbe?.observation;
    return snapshot == null ? null : readKimiCodeUsage(snapshot.data).windows.find(window => window.id === labels.window)?.resetsAt ?? null;
  },
  pipelines: kimiCodePipelines,
  getModels: getKimiCodeModels,
  runScheduledTask: runKimiCodeScheduledTask,
};
