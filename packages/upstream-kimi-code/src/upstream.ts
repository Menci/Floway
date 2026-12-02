import { assertKimiCodeUpstreamRecord } from './config.ts';
import { KIMI_CODE_DEFAULT_FLAGS } from './defaults.ts';
import { fetchKimiCodeModels } from './models.ts';
import { kimiCodePipelines } from './pipelines/index.ts';
import { runKimiCodeScheduledTask } from './probe.ts';
import { resolveEffectiveFlags, type UpstreamPlugin } from '@floway-dev/upstream';

export const kimiCodeUpstreamPlugin: UpstreamPlugin = {
  kind: 'kimi-code',
  defaultFlags: KIMI_CODE_DEFAULT_FLAGS,
  pipelines: kimiCodePipelines,
  getModels: async (record, { fetcher }) => {
    const { config } = assertKimiCodeUpstreamRecord(record);
    const enabledFlags = resolveEffectiveFlags([KIMI_CODE_DEFAULT_FLAGS, record.flagOverrides]);
    return await fetchKimiCodeModels(config, fetcher, enabledFlags);
  },
  runScheduledTask: (record, options) => runKimiCodeScheduledTask(record, options),
};
