import { ensureChatGPTAccessToken, mintChatGPTAccessToken } from './access-token.ts';
import { ChatGPTOAuthSessionTerminatedError } from './auth/oauth.ts';
import { assertChatGPTUpstreamRecord } from './config.ts';
import { CHATGPT_DEFAULT_FLAGS } from './defaults.ts';
import {
  chatgptImageUpstreamModel,
  chatgptPlanSupportsImages,
  chatgptRawToUpstreamModel,
  fetchChatGPTCatalog,
} from './models.ts';
import { chatgptPipelines } from './pipelines/index.ts';
import {
  assertChatGPTUpstreamState,
  persistChatGPTRefreshTokenRotation,
  persistChatGPTTerminalState,
} from './state.ts';
import { runChatGPTScheduledTask } from './usage-probe.ts';
import {
  resolveEffectiveFlags,
  type UpstreamGetModelsOptions,
  type UpstreamModel,
  type UpstreamPlugin,
  type UpstreamRecord,
} from '@floway-dev/upstream';

export const getChatGPTModels = async (
  record: UpstreamRecord,
  options: UpstreamGetModelsOptions,
): Promise<readonly UpstreamModel[]> => {
  assertChatGPTUpstreamRecord(record);
  assertChatGPTUpstreamState(record.state);
  const accountIdentity = record.config.accounts[0];
  const enabledFlags = resolveEffectiveFlags([CHATGPT_DEFAULT_FLAGS, record.flagOverrides]);
  const { fetcher, repo } = options;

  // A model-list refresh is the first thing a brand-new ChatGPT upstream does,
  // and it is the only place outside the data plane that mints an access token.
  // If the refresh_token has been revoked upstream, flip the row to
  // `refresh_failed` so the dashboard stops claiming the credential is active,
  // then rethrow so the caller's models-cache records the failure.
  let access;
  try {
    access = await ensureChatGPTAccessToken(
      repo.upstreams,
      record.id,
      accountIdentity.chatgptAccountId,
      (refreshToken, signal) => mintChatGPTAccessToken(
        refreshToken,
        fetcher,
        newRefreshToken => persistChatGPTRefreshTokenRotation(
          repo.upstreams,
          record.id,
          accountIdentity.chatgptAccountId,
          newRefreshToken,
          { onMissing: 'throw' },
        ),
        signal,
      ),
    );
  } catch (err) {
    if (err instanceof ChatGPTOAuthSessionTerminatedError) {
      await persistChatGPTTerminalState(
        repo.upstreams,
        record.id,
        accountIdentity.chatgptAccountId,
        'refresh_failed',
        err.upstreamMessage,
        { onMissing: 'throw' },
      );
    }
    throw err;
  }

  const raw = await fetchChatGPTCatalog({
    accessToken: access.token,
    accountId: accountIdentity.chatgptAccountId,
    fetcher,
  });
  // Surface every model the upstream returns, including ones whose ChatGPT-side
  // `visibility` is `hide` (e.g. codex-auto-review). Operators can still
  // dispatch to them through Floway and toggle them per-upstream as needed.
  const models = raw.map(r => chatgptRawToUpstreamModel(r, enabledFlags));
  if (chatgptPlanSupportsImages(access.planType ?? accountIdentity.planType ?? undefined)) {
    models.push(chatgptImageUpstreamModel(enabledFlags));
  }
  return models;
};

export const chatgptUpstreamPlugin: UpstreamPlugin = {
  kind: 'chatgpt',
  defaultFlags: CHATGPT_DEFAULT_FLAGS,
  pipelines: chatgptPipelines,
  getModels: getChatGPTModels,
  runScheduledTask: runChatGPTScheduledTask,
};
