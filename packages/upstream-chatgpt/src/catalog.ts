import {
  ensureChatGPTAccessTokenManaged,
  mintChatGPTAccessToken,
  type ChatGPTInFlightEnsureMap,
} from './access-token.ts';
import { ChatGPTOAuthSessionTerminatedError } from './auth/oauth.ts';
import { assertChatGPTUpstreamRecord } from './config.ts';
import { CHATGPT_DEFAULT_FLAGS } from './defaults.ts';
import { chatgptImageUpstreamModel, chatgptPlanSupportsImages, chatgptRawToUpstreamModel, fetchChatGPTCatalog } from './models.ts';
import { assertChatGPTUpstreamState, persistChatGPTRefreshTokenRotation, persistChatGPTTerminalState } from './state.ts';
import { getUpstreamRuntimeRepo, resolveEffectiveFlags, type Fetcher, type UpstreamModel, type UpstreamRecord, type UpstreamRuntimeRepo } from '@floway-dev/upstream';

export const getChatGPTModels = async (
  record: UpstreamRecord,
  fetcher: Fetcher,
  resolveRepo: () => UpstreamRuntimeRepo = getUpstreamRuntimeRepo,
  inFlight?: ChatGPTInFlightEnsureMap,
): Promise<UpstreamModel[]> => {
  assertChatGPTUpstreamRecord(record);
  assertChatGPTUpstreamState(record.state);
  const { chatgptAccountId: accountId, planType } = record.config.accounts[0];
  let access;
  try {
    access = await ensureChatGPTAccessTokenManaged(
      record.id,
      accountId,
      (refreshToken, signal, markPersisting) => mintChatGPTAccessToken(
        refreshToken,
        fetcher,
        token => {
          markPersisting();
          return persistChatGPTRefreshTokenRotation(record.id, accountId, token, { onMissing: 'throw', repo: resolveRepo });
        },
        signal,
      ),
      false,
      { repo: resolveRepo, inFlight },
    );
  } catch (error) {
    if (error instanceof ChatGPTOAuthSessionTerminatedError) {
      await persistChatGPTTerminalState(record.id, accountId, 'refresh_failed', error.upstreamMessage, { onMissing: 'throw', repo: resolveRepo });
    }
    throw error;
  }

  const flags = resolveEffectiveFlags([CHATGPT_DEFAULT_FLAGS, record.flagOverrides]);
  const raw = await fetchChatGPTCatalog({ accessToken: access.token, accountId, fetcher });
  // Operators can route to Codex models hidden in ChatGPT's UI.
  const models = raw.map(entry => chatgptRawToUpstreamModel(entry, flags));
  if (chatgptPlanSupportsImages(access.planType ?? planType ?? undefined)) models.push(chatgptImageUpstreamModel(flags));
  return models;
};
