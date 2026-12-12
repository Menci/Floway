import { Hono } from 'hono';
import { z } from 'zod';

import { createUpstreamRuntimeRepo, getRepo } from '@floway-dev/gateway-repo';
import {
  type AuthVars,
  backgroundSchedulerFromContext,
  getRuntimeLocation,
  userFromContext,
} from '@floway-dev/gateway-runtime';
import type { Fetcher } from '@floway-dev/http';
import type { UpstreamRecord } from '@floway-dev/upstream';
import {
  buildClaudeCodeAuthorizeUrl,
  ClaudeCodeOAuthSessionTerminatedError,
  ensureClaudeCodeAccessToken,
  fetchClaudeCodeUsageProbe,
  importClaudeCodeFromCallback,
  importClaudeCodeFromCredentialsJson,
  importClaudeCodeFromSetupTokenCallback,
  logInfo,
  mergeClaudeCodeUsageProbe,
  persistClaudeCodeUsageProbe,
  readClaudeCodeUpstreamState,
  type ClaudeCodeUpstreamConfig as StoredClaudeCodeUpstreamConfig,
  type ClaudeCodeUpstreamState as StoredClaudeCodeUpstreamState,
} from '@floway-dev/upstream-claude-code';
import {
  oauthAuthorizeUrlBody,
  recordOnlyBody,
  resolveControlPlaneFetcher,
  upstreamErrorMessage as errorMessage,
  upstreamRecordEnvelope,
  zValidator,
  type CtxWithJson,
  type UpstreamControlPlaneRouteDeps,
} from '@floway-dev/upstream-control-plane';

// Shared by claude-code OAuth + Setup-Token callbacks.
const oauthCallbackSchema = z.object({
  code: z.string().min(1),
  verifier: z.string().min(1),
  state: z.string().min(1),
});

export const claudeCodeOAuthAuthorizeUrlBody = oauthAuthorizeUrlBody;

export const claudeCodeOAuthExchangeBody = z.object({
  record: upstreamRecordEnvelope,
  credentials_json: z.string().min(1).exactOptional(),
  callback: oauthCallbackSchema.exactOptional(),
}).refine(
  b => (b.credentials_json !== undefined) !== (b.callback !== undefined),
  { message: 'Provide exactly one of credentials_json or callback' },
);

export const claudeCodeOAuthRefreshBody = recordOnlyBody;
export const claudeCodeSetupTokenAuthorizeUrlBody = oauthAuthorizeUrlBody;

export const claudeCodeSetupTokenExchangeBody = z.object({
  record: upstreamRecordEnvelope,
  callback: oauthCallbackSchema,
});

export const claudeCodeProbeBody = recordOnlyBody;

// Claude Code OAuth + setup-token + probe endpoints under the unified
// record-body contract. Create and edit share one endpoint each: the
// caller posts the draft record; when `record.id !== ''` the produced
// patch is targeted-persisted, otherwise only returned for the
// front-end to merge into its draft.
export const createClaudeCodeControlPlaneRoutes = (deps: UpstreamControlPlaneRouteDeps) => {
  const claudeCodeOAuthAuthorizeUrl = async (c: CtxWithJson<typeof claudeCodeOAuthAuthorizeUrlBody>) => {
    const { record, challenge, state } = c.req.valid('json');
    const accessError = await deps.fullUpstreamActionError(userFromContext(c), record.id);
    if (accessError) return c.json({ error: accessError.error }, accessError.status);
    const authorize_url = buildClaudeCodeAuthorizeUrl({ state, codeChallenge: challenge, kind: 'oauth' });
    return c.json({ authorize_url });
  };

  const claudeCodeSetupTokenAuthorizeUrl = async (c: CtxWithJson<typeof claudeCodeSetupTokenAuthorizeUrlBody>) => {
    const { record, challenge, state } = c.req.valid('json');
    const accessError = await deps.fullUpstreamActionError(userFromContext(c), record.id);
    if (accessError) return c.json({ error: accessError.error }, accessError.status);
    const authorize_url = buildClaudeCodeAuthorizeUrl({ state, codeChallenge: challenge, kind: 'setup-token' });
    return c.json({ authorize_url });
  };

  const claudeCodeOAuthExchange = async (c: CtxWithJson<typeof claudeCodeOAuthExchangeBody>) => {
    const body = c.req.valid('json');
    const { record } = body;
    const accessError = await deps.fullUpstreamActionError(userFromContext(c), record.id);
    if (accessError) return c.json({ error: accessError.error }, accessError.status);
    if (record.kind !== 'claude-code') return c.json({ error: 'Upstream is not a Claude Code upstream' }, 400);

    let fetcher: Fetcher;
    try {
      fetcher = await resolveControlPlaneFetcher({
        override: record.proxy_fallback_list,
        upstreamId: record.id || undefined,
        runtimeLocation: getRuntimeLocation(c.req.raw),
      });
    } catch (err) {
      return c.json({ error: errorMessage(err) }, 400);
    }

    let ingestion: { config: StoredClaudeCodeUpstreamConfig; state: StoredClaudeCodeUpstreamState };
    try {
      if (body.credentials_json !== undefined) {
        ingestion = await importClaudeCodeFromCredentialsJson(body.credentials_json, fetcher);
      } else {
        const cb = body.callback!;
        ingestion = await importClaudeCodeFromCallback({ code: cb.code, pkceVerifier: cb.verifier, state: cb.state, fetcher });
      }
    } catch (err) {
      return c.json({ error: errorMessage(err) }, 400);
    }

    if (record.id !== '') {
      const dbRecord = await getRepo().upstreams.getById(record.id);
      if (!dbRecord) return c.json({ error: 'Upstream not found' }, 404);
      if (dbRecord.kind !== 'claude-code') return c.json({ error: 'Upstream is not a Claude Code upstream' }, 400);
      const next: UpstreamRecord = {
        ...dbRecord,
        config: ingestion.config,
        state: ingestion.state,
        updatedAt: new Date().toISOString(),
      };
      await deps.saveUpstream({
        previous: dbRecord,
        next,
        refreshContext: {
          runtimeLocation: getRuntimeLocation(c.req.raw),
          scheduler: backgroundSchedulerFromContext(c),
        },
      });
    }

    return c.json({ patch: { config: ingestion.config, state: ingestion.state } });
  };

  const claudeCodeSetupTokenExchange = async (c: CtxWithJson<typeof claudeCodeSetupTokenExchangeBody>) => {
    const { record, callback } = c.req.valid('json');
    const accessError = await deps.fullUpstreamActionError(userFromContext(c), record.id);
    if (accessError) return c.json({ error: accessError.error }, accessError.status);
    if (record.kind !== 'claude-code') return c.json({ error: 'Upstream is not a Claude Code upstream' }, 400);

    let fetcher: Fetcher;
    try {
      fetcher = await resolveControlPlaneFetcher({
        override: record.proxy_fallback_list,
        upstreamId: record.id || undefined,
        runtimeLocation: getRuntimeLocation(c.req.raw),
      });
    } catch (err) {
      return c.json({ error: errorMessage(err) }, 400);
    }

    let ingestion: { config: StoredClaudeCodeUpstreamConfig; state: StoredClaudeCodeUpstreamState };
    try {
      ingestion = await importClaudeCodeFromSetupTokenCallback({
        code: callback.code,
        pkceVerifier: callback.verifier,
        state: callback.state,
        fetcher,
      });
    } catch (err) {
      return c.json({ error: errorMessage(err) }, 400);
    }

    if (record.id !== '') {
      const dbRecord = await getRepo().upstreams.getById(record.id);
      if (!dbRecord) return c.json({ error: 'Upstream not found' }, 404);
      if (dbRecord.kind !== 'claude-code') return c.json({ error: 'Upstream is not a Claude Code upstream' }, 400);
      const next: UpstreamRecord = {
        ...dbRecord,
        config: ingestion.config,
        state: ingestion.state,
        updatedAt: new Date().toISOString(),
      };
      await deps.saveUpstream({
        previous: dbRecord,
        next,
        refreshContext: {
          runtimeLocation: getRuntimeLocation(c.req.raw),
          scheduler: backgroundSchedulerFromContext(c),
        },
      });
    }

    return c.json({ patch: { config: ingestion.config, state: ingestion.state } });
  };

  const claudeCodeOAuthRefresh = async (c: CtxWithJson<typeof claudeCodeOAuthRefreshBody>) => {
    const { record } = c.req.valid('json');
    const accessError = await deps.fullUpstreamActionError(userFromContext(c), record.id);
    if (accessError) return c.json({ error: accessError.error }, accessError.status);
    if (record.kind !== 'claude-code') return c.json({ error: 'Upstream is not a Claude Code upstream' }, 400);
    // Refresh delegates to the data plane's `ensureClaudeCodeAccessToken`
    // with `force: true` so operator clicks and data-plane requests share
    // the same rotation + sibling-race recovery path (no duplicated CAS
    // logic, no divergence). Create-state refresh has no target — the
    // just-completed OAuth exchange handed the client a brand-new
    // refresh_token that has no reason to rotate yet.
    if (record.id === '') return c.json({ error: 'refresh requires a persisted upstream' }, 400);

    const parsedState = readClaudeCodeUpstreamState(record.state);
    const account = parsedState.accounts[0];
    if (account.state !== 'active') {
      return c.json({ error: `Claude Code upstream is ${account.state}; re-run OAuth exchange to recover` }, 400);
    }
    if (account.tokenKind === 'setup-token') {
      return c.json({ error: 'Setup-token credentials cannot be refreshed; re-run setup-token exchange to rotate' }, 400);
    }

    let fetcher: Fetcher;
    try {
      fetcher = await resolveControlPlaneFetcher({
        override: record.proxy_fallback_list,
        upstreamId: record.id,
        runtimeLocation: getRuntimeLocation(c.req.raw),
      });
    } catch (err) {
      return c.json({ error: errorMessage(err) }, 400);
    }

    try {
      // `ensureClaudeCodeAccessToken` handles the whole flow: read state,
      // CAS-write the rotated refresh_token alongside the fresh access
      // token, and flip the row to refresh_failed on a terminal OAuth
      // error. All this handler contributes is the HTTP framing.
      await ensureClaudeCodeAccessToken({ upstreamId: record.id, repo: getRepo().upstreams, fetcher, force: true });
    } catch (err) {
      if (err instanceof ClaudeCodeOAuthSessionTerminatedError) {
        return c.json({ error: `Claude Code refresh failed: ${err.upstreamMessage}. Re-run OAuth exchange to recover.` }, 400);
      }
      return c.json({ error: errorMessage(err) }, 502);
    }

    const updated = await getRepo().upstreams.getById(record.id);
    if (!updated) return c.json({ error: 'Upstream not found' }, 404);
    return c.json({ patch: { state: updated.state } });
  };

  const claudeCodeProbe = async (c: CtxWithJson<typeof claudeCodeProbeBody>) => {
    const { record } = c.req.valid('json');
    const accessError = await deps.fullUpstreamActionError(userFromContext(c), record.id);
    if (accessError) return c.json({ error: accessError.error }, accessError.status);
    if (record.kind !== 'claude-code') return c.json({ error: 'Quota probe is only supported for claude-code upstreams' }, 400);
    const actor = userFromContext(c).id;

    let fetcher: Fetcher;
    try {
      fetcher = await resolveControlPlaneFetcher({
        override: record.proxy_fallback_list,
        upstreamId: record.id || undefined,
        runtimeLocation: getRuntimeLocation(c.req.raw),
      });
    } catch (err) {
      return c.json({ error: errorMessage(err) }, 400);
    }

    // Resolving a fresh access token demands DB access (the token cache
    // and CAS-guarded refresh live there), so probe on a create-state
    // record requires that the caller has ensured a fresh access_token
    // sits in draft.state.accounts[0].accessToken from the OAuth
    // exchange step. In edit state, we can call the standard cache
    // helper that reads / refreshes from DB.
    let accessToken: string;
    try {
      if (record.id !== '') {
        const access = await ensureClaudeCodeAccessToken({
          upstreamId: record.id,
          repo: getRepo().upstreams,
          fetcher,
        });
        accessToken = access.entry.token;
      } else {
        const parsedState = readClaudeCodeUpstreamState(record.state);
        const account = parsedState.accounts[0];
        if (!account.accessToken?.token) {
          return c.json({ error: 'Draft account has no fresh access token; run OAuth refresh first' }, 400);
        }
        accessToken = account.accessToken.token;
      }
    } catch (err) {
      logInfo('claude_code_admin_action', { upstream_id: record.id, action: 'quota_probe', actor, outcome: 'error', error: errorMessage(err) });
      if (err instanceof ClaudeCodeOAuthSessionTerminatedError) {
        return c.json({ error: `Claude Code refresh failed: ${err.upstreamMessage}` }, 503);
      }
      return c.json({ error: errorMessage(err) }, 502);
    }

    let probe;
    try {
      probe = await fetchClaudeCodeUsageProbe(accessToken, fetcher);
    } catch (err) {
      logInfo('claude_code_admin_action', { upstream_id: record.id, action: 'quota_probe', actor, outcome: 'error', error: errorMessage(err) });
      return c.json({ error: errorMessage(err) }, 502);
    }

    const merged = mergeClaudeCodeUsageProbe(readClaudeCodeUpstreamState(record.state), probe);
    if (record.id !== '') await persistClaudeCodeUsageProbe(record.id, probe, createUpstreamRuntimeRepo(getRepo()));

    logInfo('claude_code_admin_action', { upstream_id: record.id, action: 'quota_probe', actor, outcome: 'ok' });
    return c.json({
      fetched_at: probe.fetched_at,
      body: probe.body,
      patch: { state: merged },
    });
  };

  return new Hono<{ Variables: AuthVars }>()
    .post('/oauth/authorize-url', zValidator('json', claudeCodeOAuthAuthorizeUrlBody), claudeCodeOAuthAuthorizeUrl)
    .post('/oauth/exchange', zValidator('json', claudeCodeOAuthExchangeBody), claudeCodeOAuthExchange)
    .post('/oauth/refresh', zValidator('json', claudeCodeOAuthRefreshBody), claudeCodeOAuthRefresh)
    .post('/setup-token/authorize-url', zValidator('json', claudeCodeSetupTokenAuthorizeUrlBody), claudeCodeSetupTokenAuthorizeUrl)
    .post('/setup-token/exchange', zValidator('json', claudeCodeSetupTokenExchangeBody), claudeCodeSetupTokenExchange)
    .post('/probe', zValidator('json', claudeCodeProbeBody), claudeCodeProbe);
};
