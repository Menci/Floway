import { assertOllamaUpstreamRecord } from './config.ts';
import { OLLAMA_DEFAULT_OPTIONS } from './defaults.ts';
import { getOllamaModels, projectOllamaManualModels } from './models.ts';
import { ollamaPipelines } from './pipelines/index.ts';
import { readOllamaUpstreamState } from './state.ts';
import { runOllamaScheduledTask } from './usage-probe.ts';
import type { UpstreamRegistration } from '@floway-dev/upstream';
import { readOllamaAccountUsage, resolveUpstreamMetricDisplay } from '@floway-dev/upstream-ollama-shared';

export const ollamaUpstreamRegistration: UpstreamRegistration = {
  kind: 'ollama',
  defaultOptions: OLLAMA_DEFAULT_OPTIONS,
  catalogMode: 'hybrid',
  resolveUpstreamMetricDisplay,
  readUpstreamMetricResetAt(record, { name, labels }) {
    const snapshot = readOllamaUpstreamState(record.state).usageProbe?.observation;
    if (snapshot == null) return null;
    const { included } = readOllamaAccountUsage(snapshot.data);
    if (included.kind === 'credits') return name === 'balance.usd' && labels.source === 'included' ? included.until : null;
    if (name !== 'quota.remaining_percent' || (labels.window !== 'session' && labels.window !== 'weekly')) return null;
    return included[labels.window].resetsAt;
  },
  sameRemoteConnection: (previous, next) => {
    const prevCfg = assertOllamaUpstreamRecord(previous).config;
    const nextCfg = assertOllamaUpstreamRecord(next).config;
    return prevCfg.baseUrl === nextCfg.baseUrl && prevCfg.apiKey === nextCfg.apiKey;
  },
  pipelines: ollamaPipelines,
  getModels: getOllamaModels,
  projectManualModels: projectOllamaManualModels,
  runScheduledTask: runOllamaScheduledTask,
};
