import { isObject } from '../../../auth/guards.ts';
import { type ChatGPTAccountIdentity, type ChatGPTUpstreamConfig } from '../../../config.ts';
import {
  findChatGPTAccountIndex,
  readChatGPTUpstreamState,
  type ChatGPTAccountCredential,
} from '../../../state.ts';
import { isJsonObject } from '@floway-dev/protocols/common';
import type { ProtocolError, UpstreamsRepoSlim, UpstreamSnapshot } from '@floway-dev/upstream';

export const chatgptConfigAccountIdentity = (upstream: UpstreamSnapshot): ChatGPTAccountIdentity => {
  const config = upstream.config as ChatGPTUpstreamConfig;
  return config.accounts[0];
};

export const readChatGPTActiveAccount = async (
  repo: UpstreamsRepoSlim,
  upstream: UpstreamSnapshot,
): Promise<{ readonly identity: ChatGPTAccountIdentity; readonly account: ChatGPTAccountCredential }> => {
  const identity = chatgptConfigAccountIdentity(upstream);
  const fresh = await repo.getById(upstream.id);
  if (!fresh) {
    throw new Error(`ChatGPT upstream ${upstream.id} disappeared mid-request`);
  }
  const state = readChatGPTUpstreamState(fresh.state);
  const idx = findChatGPTAccountIndex(state, identity.chatgptAccountId);
  if (idx < 0) {
    throw new Error(`ChatGPT upstream ${upstream.id} state has no credential for account ${identity.chatgptAccountId}`);
  }
  return { identity, account: state.accounts[idx]! };
};

export const chatgptUnavailableError = (message: string, status = 503): ProtocolError => ({
  body: { error: { type: 'chatgpt_upstream_unavailable', message } },
  source: 'local',
  status,
});

export const chatgptImageUnavailableError = (): ProtocolError => ({
  body: {
    error: {
      type: 'image_tools_unavailable',
      message: 'ChatGPT Free accounts do not provide Codex image tools.',
    },
  },
  source: 'local',
  status: 403,
});

export const parseChatGPT401Body = (
  body: ProtocolError['body'],
): { readonly code: string | null; readonly message: string } => {
  if (typeof body === 'string') {
    return { code: null, message: body.slice(0, 256) };
  }
  if (!isJsonObject(body)) {
    return { code: null, message: JSON.stringify(body).slice(0, 256) };
  }
  const err = isObject(body.error) ? body.error : null;
  const code = err !== null && typeof err.code === 'string' ? err.code : null;
  const message = err !== null && typeof err.message === 'string'
    ? err.message
    : typeof body.detail === 'string'
      ? body.detail
      : JSON.stringify(body).slice(0, 256);
  return { code, message };
};
