import { ensureChatGPTAccessToken } from './access-token.ts';
import { assertChatGPTUpstreamRecord } from './config.ts';
import { CHATGPT_DEFAULT_FLAGS } from './defaults.ts';
import {
  chatgptImageUpstreamModel,
  chatgptPlanSupportsImages,
  chatgptRawToUpstreamModel,
  fetchChatGPTCatalog,
} from './models.ts';
import { chatgptPipelines } from './pipelines/index.ts';
import { assertChatGPTUpstreamState } from './state.ts';
import { runChatGPTScheduledTask } from './usage-probe.ts';
import { resolveEffectiveFlags, type UpstreamPlugin } from '@floway-dev/upstream';

export const chatgptUpstreamPlugin: UpstreamPlugin = {
  kind: 'chatgpt',
  defaultFlags: CHATGPT_DEFAULT_FLAGS,
  pipelines: chatgptPipelines,
  getModels: async (record, options) => {
    assertChatGPTUpstreamRecord(record);
    assertChatGPTUpstreamState(record.state);
    const accountIdentity = record.config.accounts[0];
    const enabledFlags = resolveEffectiveFlags([CHATGPT_DEFAULT_FLAGS, record.flagOverrides]);

    const access = await ensureChatGPTAccessToken({
      upstreamId: record.id,
      accountId: accountIdentity.chatgptAccountId,
      repo: options.repo.upstreams,
      fetcher: options.fetcher,
    });
    const raw = await fetchChatGPTCatalog({
      accessToken: access.token,
      accountId: accountIdentity.chatgptAccountId,
      fetcher: options.fetcher,
    });
    // Surface every model the upstream returns, including ones whose
    // ChatGPT-side `visibility` is `hide` (e.g. codex-auto-review).
    const models = raw.map(entry => chatgptRawToUpstreamModel(entry, enabledFlags));
    if (chatgptPlanSupportsImages(access.planType ?? accountIdentity.planType ?? undefined)) {
      models.push(chatgptImageUpstreamModel(enabledFlags));
    }
    return models;
  },
  runScheduledTask: (record, options) => runChatGPTScheduledTask(record, options),
};
