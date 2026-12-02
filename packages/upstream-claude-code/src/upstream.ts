import { ensureClaudeCodeAccessToken } from './access-token.ts';
import { assertClaudeCodeUpstreamRecord } from './config.ts';
import { CLAUDE_CODE_DEFAULT_FLAGS } from './defaults.ts';
import { callClaudeCodeAnthropicMessages } from './fetch.ts';
import { buildClaudeCodeCatalog, fetchClaudeCodeModelsList } from './models.ts';
import { runClaudeCodeScheduledTask } from './scheduled.ts';
import { assertClaudeCodeUpstreamState } from './state.ts';
import {
  getUpstreamRuntimeRepo,
  resolveEffectiveFlags,
  type UpstreamInstance,
  type Upstream,
  type UpstreamRecord,
} from '@floway-dev/upstream';
import {
  CLAUDE_CODE_INBOUND_HEADER_ALLOWLIST,
  runWithClaudeCodeAnthropicMessagesProfile,
} from '@floway-dev/upstream/client-profiles';

export const createClaudeCodeUpstream = (record: UpstreamRecord): Upstream => {
  assertClaudeCodeUpstreamRecord(record);
  assertClaudeCodeUpstreamState(record.state);

  const enabledFlags = resolveEffectiveFlags([CLAUDE_CODE_DEFAULT_FLAGS, record.flagOverrides]);

  const instance: UpstreamInstance = {
    runScheduledTask: options => runClaudeCodeScheduledTask(record, options),
    callAlphaSearch: rejectUnsupported('callAlphaSearch'),
    // Catalog refresh mints an access token and hits /v1/models on every
    // dispatcher poll. `ensureClaudeCodeAccessToken` flips the row to
    // `refresh_failed` and throws `ClaudeCodeOAuthSessionTerminatedError`
    // when the refresh_token has died; the throw propagates so the catalog
    // cache records the failure and surfaces it on the dashboard.
    getModels: async fetcher => {
      const access = await ensureClaudeCodeAccessToken({
        upstreamId: record.id,
        repo: getUpstreamRuntimeRepo().upstreams,
        fetcher,
      });
      const apiModels = await fetchClaudeCodeModelsList(access.entry.token, fetcher);
      return buildClaudeCodeCatalog(apiModels, enabledFlags);
    },

    callAnthropicMessages: async (model, body, signal: AbortSignal | undefined, opts) =>
      await runWithClaudeCodeAnthropicMessagesProfile(
        {
          upstreamId: record.id,
          model,
          body,
          headers: opts.headers,
          anthropicBeta: opts.anthropicBeta,
          ...(opts.sessionSeedText !== undefined ? { sessionSeedText: opts.sessionSeedText } : {}),
        },
        // `callClaudeCodeAnthropicMessages` re-attaches the dated upstream id
        // (from `model.upstreamData.upstreamModelId`) on the wire so Anthropic
        // sees a stable per-revision id rather than the public catalog alias.
        async ({ body: wireBody, shaped }) => await callClaudeCodeAnthropicMessages({
          upstreamId: record.id,
          model,
          body: wireBody,
          shaped,
          signal,
          call: opts,
        }),
      ),

    // Only /v1/messages is supported; reject any other endpoint loudly so a
    // dispatcher routing bug surfaces instead of a silent shape mismatch.
    callAnthropicMessagesCountTokens: rejectUnsupported('callAnthropicMessagesCountTokens'),
    callGeminiGenerateContent: rejectUnsupported('callGeminiGenerateContent'),
    callGeminiGenerateContentCountTokens: rejectUnsupported('callGeminiGenerateContentCountTokens'),
    callOpenAICompletions: rejectUnsupported('callOpenAICompletions'),
    callOpenAIChatCompletions: rejectUnsupported('callOpenAIChatCompletions'),
    callOpenAIResponses: rejectUnsupported('callOpenAIResponses'),
    callOpenAIEmbeddings: rejectUnsupported('callOpenAIEmbeddings'),
    callOpenAIImagesGenerations: rejectUnsupported('callOpenAIImagesGenerations'),
    callOpenAIImagesEdits: rejectUnsupported('callOpenAIImagesEdits'),
    callOpenAIAudioTranscriptions: rejectUnsupported('callOpenAIAudioTranscriptions'),
    callRerank: rejectUnsupported('callRerank'),
    callDecision: rejectUnsupported('callDecision'),
  };

  return {
    upstreamId: record.id,
    kind: 'claude-code',
    name: record.name,
    inboundHeaderAllowlist: CLAUDE_CODE_INBOUND_HEADER_ALLOWLIST,
    instance,
  };
};

const rejectUnsupported = (capability: string) => (): Promise<never> =>
  Promise.reject(new Error(`Claude Code upstream does not implement ${capability}`));
