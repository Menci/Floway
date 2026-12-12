import { Hono, type Next } from 'hono';

import { createAccessRecord, deleteAccessRecord, getPermissionsData, listAccessRecords, reorderAccessRecords, resolveAccess, updateAccessRecord } from './access-control/routes.ts';
import { AGENT_SETUP_ROUTE_PATH, agentSetupControlRoutes } from './agent-setup.ts';
import { createKey, deleteKey, listKeys, rotateKey, updateKey } from './api-keys/routes.ts';
import { authLogin, authLogout, authMe } from './auth/routes.ts';
import { getClientSettings, getCodexModelsPreview, putGlobalClientSettings, putOwnClientSettings } from './client-settings/routes.ts';
import { exportData, importData } from './data-transfer/routes.ts';
import { dumpRoutes } from './dump.ts';
import { createGroup, deleteGroup, listGroups, setGroupMember, updateGroup } from './groups/routes.ts';
import { createAlias, deleteAlias, listAliases, updateAlias } from './model-aliases/routes.ts';
import { controlPlaneModels } from './models/routes.ts';
import { performanceOverview } from './performance/routes.ts';
import { createProxy, deleteProxy, listAllBackoffs, listProxies, listProxyBackoffs, listProxyOptions, resetProxyBackoffs, testProxy, updateProxy } from './proxies/routes.ts';
import { accessRecordBody, upstreamMetricsQuery, upstreamOptionsQuery, authLoginBody, changeOwnPasswordBody, clientSettingsOverridesBody, codexModelsQuery, updateOwnPreferencesBody, claudeCodeOAuthAuthorizeUrlBody, claudeCodeOAuthExchangeBody, claudeCodeOAuthRefreshBody, claudeCodeProbeBody, claudeCodeSetupTokenAuthorizeUrlBody, claudeCodeSetupTokenExchangeBody, chatgptImportExchangeBody, chatgptImportPreviewBody, chatgptOAuthAuthorizeUrlBody, chatgptOAuthRefreshBody, chatgptRateLimitResetConsumeBody, chatgptRateLimitResetCreditsBody, copilotOAuthDeviceLoginPollBody, copilotOAuthDeviceLoginStartBody, copilotQuotaBody, createAliasBody, createGroupBody, createKeyBody, createProxyBody, createUpstreamBody, createUserBody, exportQuery, importBody, modelsQuery, kimiCodeUsageBody, ollamaUsageBody, performanceQuery, proxyOptionsQuery, resetBackoffBody, reorderAccessRecordsBody, reorderUpstreamsBody, resolveAccessBody, rotateKeyBody, siteSettingsBody, testProxyBody, tokenUsageOverviewQuery, tokenUsageQuery, updateAliasBody, updateGroupBody, updateKeyBody, updateProxyBody, updateUpstreamBody, updateUserBody, webSearchConfigSchema, webSearchUsageQuery } from './schemas.ts';
import { getWebSearchConfigRoute, putWebSearchConfigRoute, testWebSearchConfigRoute } from './search-config/routes.ts';
import { webSearchUsage } from './search-usage/routes.ts';
import { getSiteSettings, putSiteSettings } from './site-settings/routes.ts';
import { tokenUsageOverview } from './token-usage/overview.ts';
import { tokenUsage } from './token-usage/routes.ts';
import { upstreamMetrics } from './upstream-metrics/routes.ts';
import { chatgptImportExchange, chatgptImportPreview, chatgptOAuthAuthorizeUrl, chatgptOAuthRefresh, chatgptRateLimitResetConsume, chatgptRateLimitResetCredits } from './upstreams/chatgpt.ts';
import { claudeCodeOAuthAuthorizeUrl, claudeCodeOAuthExchange, claudeCodeOAuthRefresh, claudeCodeProbe, claudeCodeSetupTokenAuthorizeUrl, claudeCodeSetupTokenExchange } from './upstreams/claude-code.ts';
import { copilotOAuthDeviceLoginPoll, copilotOAuthDeviceLoginStart, copilotQuota } from './upstreams/copilot.ts';
import { kimiCodeUsage } from './upstreams/kimi-code.ts';
import { fetchSavedModels } from './upstreams/models.ts';
import { ollamaUsage } from './upstreams/ollama.ts';
import { createUpstream, deleteUpstream, getUpstream, getUpstreamBlueprint, listUpstreamOptions, listUpstreams, reorderUpstreams, updateUpstream } from './upstreams/routes.ts';
import { changeOwnPassword, createUser, deleteUser, getUserDirectory, listUsers, updateOwnPreferences, updateUser } from './users/routes.ts';
import { type AuthedContext, type AuthVars, controlPlaneAuthMiddleware, userFromContext } from '../middleware/auth.ts';
import { zValidator } from '../middleware/zod-validator.ts';
import { getRuntimeInfo } from '../runtime/runtime-info.ts';

const adminOnlyMiddleware = async (c: AuthedContext, next: Next) => {
  if (!userFromContext(c).isAdmin) {
    return c.json({ error: 'Admin privileges required' }, 403);
  }
  await next();
};

// Chained route registration is required so Hono flows per-path types into
// the exported `controlPlaneRoutes` type; RPC clients consume it for path/
// method autocomplete and request/response inference. The `Variables` generic
// mirrors `app.ts` so c.set / c.get stay type-checked inside every handler
// registered here (and inside the inner admin-gated sub-app).
export const controlPlaneRoutes = new Hono<{ Variables: AuthVars }>()
  .get('/api/health', c => c.json({ status: 'ok', service: 'floway' }))
  .get('/favicon.ico', () => new Response(null, { status: 204 }))
  .post('/auth/login', zValidator('json', authLoginBody), authLogin)
  // Public read: the sign-in page renders the site name before authentication.
  .get('/api/site-settings', getSiteSettings)
  // Mount control-plane auth structurally after the public endpoints above so
  // every remaining /api/* and /auth/* route requires a session or API key
  // without leaking into the data plane.
  .use('/api/*', controlPlaneAuthMiddleware)
  .use('/auth/*', controlPlaneAuthMiddleware)
  .post('/auth/logout', authLogout)
  .get('/auth/me', authMe)
  .get('/api/runtime-info', c => c.json(getRuntimeInfo(c.req.raw)))
  .get('/api/client-settings', getClientSettings)
  .get('/api/client-settings/codex-models', zValidator('query', codexModelsQuery), getCodexModelsPreview)
  .get('/api/keys', listKeys)
  .post('/api/keys', zValidator('json', createKeyBody), createKey)
  .post('/api/keys/:id/rotate', zValidator('json', rotateKeyBody), rotateKey)
  .patch('/api/keys/:id', zValidator('json', updateKeyBody), updateKey)
  .delete('/api/keys/:id', deleteKey)
  .get('/api/token-usage', zValidator('query', tokenUsageQuery), tokenUsage)
  .get('/api/token-usage/overview', zValidator('query', tokenUsageOverviewQuery), tokenUsageOverview)
  .get('/api/search-usage', zValidator('query', webSearchUsageQuery), webSearchUsage)
  .get('/api/performance/overview', zValidator('query', performanceQuery), performanceOverview)
  .get('/api/upstream-metrics', zValidator('query', upstreamMetricsQuery), upstreamMetrics)
  .get('/api/models', zValidator('query', modelsQuery), controlPlaneModels)
  .get('/api/upstreams', listUpstreams)
  .get('/api/upstreams/blueprint', adminOnlyMiddleware, getUpstreamBlueprint)
  .post('/api/upstreams/reorder', zValidator('json', reorderUpstreamsBody), reorderUpstreams)
  .get('/api/upstreams/:id', getUpstream)
  .patch('/api/upstreams/:id', zValidator('json', updateUpstreamBody), updateUpstream)
  .post('/api/upstreams/:id/list-models', fetchSavedModels)
  .post('/api/upstreams/copilot/oauth/device-login/start', zValidator('json', copilotOAuthDeviceLoginStartBody), copilotOAuthDeviceLoginStart)
  .post('/api/upstreams/copilot/oauth/device-login/poll', zValidator('json', copilotOAuthDeviceLoginPollBody), copilotOAuthDeviceLoginPoll)
  .post('/api/upstreams/copilot/quota', zValidator('json', copilotQuotaBody), copilotQuota)
  .post('/api/upstreams/chatgpt/import/preview', zValidator('json', chatgptImportPreviewBody), chatgptImportPreview)
  .post('/api/upstreams/chatgpt/import/exchange', zValidator('json', chatgptImportExchangeBody), chatgptImportExchange)
  .post('/api/upstreams/chatgpt/oauth/authorize-url', zValidator('json', chatgptOAuthAuthorizeUrlBody), chatgptOAuthAuthorizeUrl)
  .post('/api/upstreams/chatgpt/oauth/refresh', zValidator('json', chatgptOAuthRefreshBody), chatgptOAuthRefresh)
  .post('/api/upstreams/chatgpt/reset-credits', zValidator('json', chatgptRateLimitResetCreditsBody), chatgptRateLimitResetCredits)
  .post('/api/upstreams/chatgpt/reset-credits/consume', zValidator('json', chatgptRateLimitResetConsumeBody), chatgptRateLimitResetConsume)
  .post('/api/upstreams/claude-code/oauth/authorize-url', zValidator('json', claudeCodeOAuthAuthorizeUrlBody), claudeCodeOAuthAuthorizeUrl)
  .post('/api/upstreams/claude-code/oauth/exchange', zValidator('json', claudeCodeOAuthExchangeBody), claudeCodeOAuthExchange)
  .post('/api/upstreams/claude-code/oauth/refresh', zValidator('json', claudeCodeOAuthRefreshBody), claudeCodeOAuthRefresh)
  .post('/api/upstreams/claude-code/setup-token/authorize-url', zValidator('json', claudeCodeSetupTokenAuthorizeUrlBody), claudeCodeSetupTokenAuthorizeUrl)
  .post('/api/upstreams/claude-code/setup-token/exchange', zValidator('json', claudeCodeSetupTokenExchangeBody), claudeCodeSetupTokenExchange)
  .post('/api/upstreams/claude-code/probe', zValidator('json', claudeCodeProbeBody), claudeCodeProbe)
  .post('/api/upstreams/kimi-code/usage', zValidator('json', kimiCodeUsageBody), kimiCodeUsage)
  .post('/api/upstreams/ollama/usage', zValidator('json', ollamaUsageBody), ollamaUsage)
  .get('/api/proxy-options', zValidator('query', proxyOptionsQuery), listProxyOptions)
  // Minimal upstream picker exposed to non-admin users so they can scope a key
  // to specific upstreams. Returns id/name/provider/enabled only — no config,
  // no flag overrides, no model lists. Model.Use remains the authorization
  // gate at catalog and dispatch time; this endpoint only feeds picker labels.
  .get('/api/upstream-options', zValidator('query', upstreamOptionsQuery), listUpstreamOptions)
  .route('/api/dump', dumpRoutes)
  // Per-user Agent Setup lease control routes (POST / PUT / heartbeat). Not
  // admin-gated. The public GET/HEAD setup-script routes are mounted separately
  // in app.ts, ahead of this middleware chain.
  .route(AGENT_SETUP_ROUTE_PATH, agentSetupControlRoutes)
  // Self-service password change is session-only (the current-password check
  // pairs with a logged-in dashboard session); admins reset other users'
  // passwords through PATCH /api/users/:id below, which is admin-gated.
  .patch('/api/users/me/password', zValidator('json', changeOwnPasswordBody), changeOwnPassword)
  .patch('/api/users/me/preferences', zValidator('json', updateOwnPreferencesBody), updateOwnPreferences)
  .put('/api/users/me/client-settings', zValidator('json', clientSettingsOverridesBody), putOwnClientSettings)
  .get('/api/permissions', getPermissionsData)
  .get('/api/access-records', listAccessRecords)
  .post('/api/access-resolve', zValidator('json', resolveAccessBody), resolveAccess)
  .route('/api', new Hono<{ Variables: AuthVars }>()
    .use('*', adminOnlyMiddleware)
    .get('/users', listUsers)
    .get('/user-directory', getUserDirectory)
    .post('/users', zValidator('json', createUserBody), createUser)
    .patch('/users/:id', zValidator('json', updateUserBody), updateUser)
    .delete('/users/:id', deleteUser)
    .get('/groups', listGroups)
    .post('/groups', zValidator('json', createGroupBody), createGroup)
    .patch('/groups/:id', zValidator('json', updateGroupBody), updateGroup)
    .delete('/groups/:id', deleteGroup)
    .post('/access-records', zValidator('json', accessRecordBody), createAccessRecord)
    .post('/access-records/reorder', zValidator('json', reorderAccessRecordsBody), reorderAccessRecords)
    .put('/access-records/:id', zValidator('json', accessRecordBody), updateAccessRecord)
    .delete('/access-records/:id', deleteAccessRecord)
    .put('/groups/:id/members/:userId', setGroupMember(true))
    .delete('/groups/:id/members/:userId', setGroupMember(false))
    .post('/upstreams', zValidator('json', createUpstreamBody), createUpstream)
    .delete('/upstreams/:id', deleteUpstream)
    // Proxies. Literal `/proxies/backoffs` is registered before any `/:id`
    // route so Hono matches the literal segment first.
    .get('/proxies', listProxies)
    .get('/proxies/backoffs', listAllBackoffs)
    .post('/proxies', zValidator('json', createProxyBody), createProxy)
    .post('/proxies/test', zValidator('json', testProxyBody), testProxy)
    .post('/proxies/:id/backoffs/reset', zValidator('json', resetBackoffBody), resetProxyBackoffs)
    .get('/proxies/:id/backoffs', listProxyBackoffs)
    .patch('/proxies/:id', zValidator('json', updateProxyBody), updateProxy)
    .delete('/proxies/:id', deleteProxy)
    // Model aliases. Admin-only — alias config is gateway-wide tenant state,
    // and the data-plane resolver runs above prefix routing for every request.
    .get('/aliases', listAliases)
    .post('/aliases', zValidator('json', createAliasBody), createAlias)
    .put('/aliases/:id', zValidator('json', updateAliasBody), updateAlias)
    .delete('/aliases/:id', deleteAlias)
    .put('/site-settings', zValidator('json', siteSettingsBody), putSiteSettings)
    .put('/client-settings/global', zValidator('json', clientSettingsOverridesBody), putGlobalClientSettings)
    .get('/search-config', getWebSearchConfigRoute)
    .put('/search-config', zValidator('json', webSearchConfigSchema), putWebSearchConfigRoute)
    .post('/search-config/test', zValidator('json', webSearchConfigSchema), testWebSearchConfigRoute)
    .get('/export', zValidator('query', exportQuery), exportData)
    .post('/import', zValidator('json', importBody), importData));
