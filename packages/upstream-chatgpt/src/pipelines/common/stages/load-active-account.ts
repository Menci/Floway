import { chatgptBaseSpace } from '../../space.ts';
import { readChatGPTActiveAccount } from '../lib/codex-request.ts';
import { required } from '@floway-dev/pipeline';

// Loads the active ChatGPT account identity and persisted credential once per
// request so downstream request-building and auth stages share the snapshot
// without re-parsing `upstream.config` or re-reading storage.
export const loadChatGPTActiveAccountStage = chatgptBaseSpace.stage.step({
  name: 'chatgpt:load-active-account',
  request: {
    needs: { upstream: required },
    provides: { 'chatgpt.account': required },
  },
  execute: async (req, scope) => {
    const activeAccount = await readChatGPTActiveAccount(
      scope.services.repo.upstreams,
      req.upstream,
    );
    return await scope.next({
      ...req,
      'chatgpt.account': activeAccount,
    });
  },
});
