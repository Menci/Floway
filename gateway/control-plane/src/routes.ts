import { Hono, type Context, type ExecutionContext, type Next } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { validator } from 'hono/validator';
import type { z } from 'zod';

import { createAccessRecord, deleteAccessRecord, getPermissionsData, listAccessRecords, reorderAccessRecords, resolveAccess, updateAccessRecord } from './access-control/routes.ts';
import { fullUpstreamActionError } from './access-control/upstream-edit.ts';
import { AGENT_SETUP_ROUTE_PATH, agentSetupControlRoutes } from './agent-setup.ts';
import { createKey, deleteKey, listKeys, rotateKey, updateKey } from './api-keys/routes.ts';
import { completeOidcSignIn, OIDC_START_PATH, startOidcSignIn } from './auth/oidc/routes.ts';
import {
  deleteOwnPasskey,
  finishPasskeyLogin,
  finishPasskeyRegistration,
  listOwnPasskeys,
  renameOwnPasskey,
  startPasskeyLogin,
  startPasskeyRegistration,
} from './auth/passkey/routes.ts';
import { authLogin, authLogout, authMe } from './auth/routes.ts';
import { getBootstrap } from './bootstrap/routes.ts';
import { getClientSettings, putGlobalClientSettings, putOwnClientSettings } from './client-settings/routes.ts';
import { createDataTransferRoutes } from './data-transfer/routes.ts';
import { dumpRoutes } from './dump.ts';
import { createGroup, deleteGroup, listGroups, setGroupMember, updateGroup } from './groups/routes.ts';
import { createAlias, deleteAlias, listAliases, updateAlias } from './model-aliases/routes.ts';
import { controlPlaneModels } from './models/routes.ts';
import { performanceOverview } from './performance/routes.ts';
import { createPluginRoutes, createPluginSdkRoutes, PLUGINS_API_BASE_PATH } from './plugins/routes.ts';
import { createProxy, deleteProxy, listAllBackoffs, listProxies, listProxyBackoffs, listProxyOptions, resetProxyBackoffs, testProxy, updateProxy } from './proxies/routes.ts';
import { accessRecordBody, upstreamMetricsQuery, upstreamMetricSeriesQuery, upstreamMetricResetsBody, upstreamOptionsQuery, authLoginBody, changeOwnPasswordBody, clientSettingsOverridesBody, updateOwnEmailBody, updateOwnPreferencesBody, createAliasBody, createGroupBody, createKeyBody, createProxyBody, createUserBody, exportQuery, importBody, modelsQuery, oidcCompleteBody, passkeyLoginFinishBody, passkeyRegisterFinishBody, performanceQuery, proxyOptionsQuery, renamePasskeyBody, resetBackoffBody, reorderAccessRecordsBody, reorderUpstreamsBody, resolveAccessBody, rotateKeyBody, singleSignOnSettingsSchema, singleSignOnTestBody, siteSettingsBody, testProxyBody, tokenUsageOverviewQuery, tokenUsageQuery, updateAliasBody, updateGroupBody, updateKeyBody, updateProxyBody, updateUpstreamBody, updateUserBody, webSearchConfigSchema, webSearchUsageQuery } from './schemas.ts';
import { getWebSearchConfigRoute, putWebSearchConfigRoute, testWebSearchConfigRoute } from './search-config/routes.ts';
import { webSearchUsage } from './search-usage/routes.ts';
import { saveUpstream } from './shared/save-upstreams.ts';
import { getSingleSignOn, putSingleSignOn, testSingleSignOn } from './single-sign-on/routes.ts';
import { getSiteSettings, putSiteSettings } from './site-settings/routes.ts';
import { tokenUsageOverview } from './token-usage/overview.ts';
import { tokenUsage } from './token-usage/routes.ts';
import { upstreamMetrics, upstreamMetricSeries, upstreamMetricResets } from './upstream-metrics/routes.ts';
import { createFetchSavedModels } from './upstreams/models.ts';
import { createUpstreamRouteHandlers } from './upstreams/routes.ts';
import { createUserQuota, deleteUserQuota, listQuotaResetOptions, listUserQuotas, resetUserQuota, updateUserQuota } from './user-quotas/routes.ts';
import { changeOwnPassword, createUser, deleteUser, deleteUserPasskeys, getUserDirectory, listUsers, releaseRemovedUser, updateOwnEmail, updateOwnPreferences, updateUser } from './users/routes.ts';
import type { PluginManager } from '@floway-dev/gateway-plugins';
import { createQuotaSchema, getRepo, quotaPolicySchema } from '@floway-dev/gateway-repo';
import {
  type AuthedContext,
  type AuthVars,
  controlPlaneAuthMiddleware,
  gatewayRuntimeBindingsFromContext,
  internalErrorResponse,
  userFromContext,
  zValidator,
} from '@floway-dev/gateway-runtime';
import { getFileStore } from '@floway-dev/platform';
import {
  validateCreateUpstreamBody,
  type AnyUpstreamControlPlaneRegistration,
  type CreateUpstreamBodySchema,
  type MergeUpstreamControlPlaneRoutesSchema,
  type UpstreamControlPlaneRegistry,
  type UpstreamControlPlaneRouteDeps,
} from '@floway-dev/upstream-control-plane';
import { isValidUpstreamKind } from '@floway-dev/upstream-shared';

const UPSTREAMS_API_BASE_PATH = '/api/upstreams';

export const controlPlaneOnError = (error: Error, c: Context) =>
  error instanceof HTTPException
    ? c.json({ error: error.message }, error.status)
    : internalErrorResponse(error, c);

const adminOnlyMiddleware = async (c: AuthedContext, next: Next) => {
  if (!userFromContext(c).isAdmin) {
    return c.json({ error: 'Admin privileges required' }, 403);
  }
  await next();
};

interface CachedUpstreamActionApp {
  readonly inner: Hono<{ Variables: AuthVars }>;
  readonly subApp: Hono<{ Variables: AuthVars }>;
}

const upstreamKindBasePath = (kind: string): string => `${UPSTREAMS_API_BASE_PATH}/${kind}`;

// Dispatches `/api/upstreams/:kind/*` dynamically from a cache invalidated
// synchronously on registry changes so plugin-provided and plugin-overridden
// action routes take effect immediately and evicted plugins release their
// Hono instances promptly while retaining static RPC route types.
const createDynamicUpstreamActionRoutes = <Registrations extends readonly AnyUpstreamControlPlaneRegistration[]>(
  registry: UpstreamControlPlaneRegistry<Registrations>,
  pluginManager: PluginManager,
  routeDeps: UpstreamControlPlaneRouteDeps,
) => {
  const actionRouteCache = new Map<string, CachedUpstreamActionApp>();
  const forwardedAuthVars = new WeakMap<Request, AuthVars>();

  registry.subscribe(() => {
    actionRouteCache.clear();
  });

  const getOrCreateUpstreamActionApp = (kind: string): CachedUpstreamActionApp | null => {
    const registration = registry.find(kind);
    if (registration?.createRoutes === undefined) return null;

    const cached = actionRouteCache.get(kind);
    if (cached !== undefined) return cached;

    const inner = registration.createRoutes(routeDeps);
    const subApp = new Hono<{ Variables: AuthVars }>()
      .onError(controlPlaneOnError)
      .use('*', async (subC, next) => {
        const vars = forwardedAuthVars.get(subC.req.raw);
        if (vars === undefined) {
          throw new Error('Missing forwarded AuthVars for dynamic upstream action request');
        }
        subC.set('apiKey', vars.apiKey);
        subC.set('user', vars.user);
        subC.set('sessionId', vars.sessionId);
        subC.set('authMethod', vars.authMethod);
        subC.set('clientSettings', vars.clientSettings);
        await next();
      })
      .route(upstreamKindBasePath(kind), inner);

    const entry: CachedUpstreamActionApp = { inner, subApp };
    actionRouteCache.set(kind, entry);
    return entry;
  };

  const upstreamActionRoutes = new Hono<{ Variables: AuthVars }>()
    .use('/:kind/*', async (c, next) => {
      const kind = c.req.param('kind');
      const kindPrefix = upstreamKindBasePath(kind);
      if (c.req.path === kindPrefix || !c.req.path.startsWith(`${kindPrefix}/`) || !isValidUpstreamKind(kind)) {
        await next();
        return;
      }

      const response = await pluginManager.withPluginLease(
        { upstreams: [kind] },
        () => gatewayRuntimeBindingsFromContext(c),
        async () => {
          const entry = getOrCreateUpstreamActionApp(kind);
          if (entry === null) return null;

          const subPath = c.req.path.slice(kindPrefix.length);
          const matchMethod = c.req.method === 'HEAD' ? 'GET' : c.req.method;
          const [matches] = entry.inner.router.match(matchMethod, subPath);
          const hasMatchedRoute = matches.some(([[, route]]) => route.method !== 'ALL' || route.path !== '/*');
          if (!hasMatchedRoute) return null;

          let executionCtx: ExecutionContext | undefined;
          try {
            executionCtx = c.executionCtx;
          } catch {
            executionCtx = undefined;
          }

          forwardedAuthVars.set(c.req.raw, {
            apiKey: c.get('apiKey'),
            user: c.get('user'),
            sessionId: c.get('sessionId'),
            authMethod: c.get('authMethod'),
            clientSettings: c.get('clientSettings'),
          });

          try {
            return await entry.subApp.fetch(c.req.raw, c.env, executionCtx);
          } finally {
            forwardedAuthVars.delete(c.req.raw);
          }
        },
      );

      if (response !== null) return response;
      await next();
    });

  return upstreamActionRoutes as unknown as Hono<
    { Variables: AuthVars },
    MergeUpstreamControlPlaneRoutesSchema<Registrations>,
    '/'
  >;
};

// Builds the control-plane route tree for an injected registry and plugin
// manager. `Registrations` supplies the static Hono RPC route schema for core
// paths and `/api/upstreams/<kind>/*` sub-apps while runtime dispatch resolves
// active built-in and plugin registrations from `registry`.
export const createControlPlaneRoutes = <const Registrations extends readonly AnyUpstreamControlPlaneRegistration[]>(
  registry: UpstreamControlPlaneRegistry<Registrations>,
  pluginManager: PluginManager,
) => {
  const dynamicCreateUpstreamBodyValidator = validator(
    'json',
    async (rawBody: z.input<CreateUpstreamBodySchema<Registrations>>, c) => {
      const rawKind = (rawBody as unknown as { kind?: unknown } | null)?.kind;
      const candidateKind = typeof rawKind === 'string' && rawKind.length > 0 ? rawKind : null;
      const runValidation = () => validateCreateUpstreamBody(registry, rawBody);
      const result = candidateKind !== null
        ? await pluginManager.withPluginLease(
            { upstreams: [candidateKind] },
            () => gatewayRuntimeBindingsFromContext(c),
            async () => runValidation(),
          )
        : runValidation();
      if (!result.ok) return c.json({ error: result.error }, 400);
      return result.data as unknown as z.output<CreateUpstreamBodySchema<Registrations>>;
    },
  );
  const {
    listUpstreams,
    reorderUpstreams,
    listUpstreamOptions,
    getUpstreamBlueprint,
    getUpstream,
    createUpstream,
    updateUpstream,
    deleteUpstream,
  } = createUpstreamRouteHandlers(registry, pluginManager);
  const fetchSavedModels = createFetchSavedModels(registry, pluginManager);
  const { exportData, importData } = createDataTransferRoutes(registry, pluginManager);
  const typedUpstreamActionRoutes = createDynamicUpstreamActionRoutes(registry, pluginManager, {
    saveUpstream: change => saveUpstream(
      change,
      (kind, fn) => pluginManager.withPluginLease(
        { upstreams: [kind] },
        () => ({ repo: getRepo(), fileStore: getFileStore() }),
        fn,
      ),
    ),
    fullUpstreamActionError,
  });

  return new Hono<{ Variables: AuthVars }>()
    .get('/api/health', c => c.json({ status: 'ok', service: 'floway' }))
    .get('/favicon.ico', () => new Response(null, { status: 204 }))
    .post('/auth/login', zValidator('json', authLoginBody), authLogin)
    .post('/auth/passkey/login/start', startPasskeyLogin)
    .post('/auth/passkey/login/finish', zValidator('json', passkeyLoginFinishBody), finishPasskeyLogin)
    .get(OIDC_START_PATH, startOidcSignIn)
    .post('/auth/oidc/complete', zValidator('json', oidcCompleteBody), completeOidcSignIn)
    // Public read: fetched at dashboard boot before authentication and
    // refreshed when single sign-on settings change.
    .get('/api/bootstrap', getBootstrap)
    // Public read: self-hosted Plugin SDK bundle, skill guide, and metadata
    // carry only open-source host declarations so coding agents and developers
    // can fetch `skill.md` and download `@floway-dev/plugin-sdk` without credentials.
    .route('/api/plugins/sdk', createPluginSdkRoutes())
    // Mount control-plane auth structurally after the public endpoints above so
    // every remaining /api/* and /auth/* route requires a session, admin key, or
    // API key without leaking into the data plane.
    .use('/api/*', controlPlaneAuthMiddleware)
    .use('/auth/*', controlPlaneAuthMiddleware)
    .post('/auth/logout', authLogout)
    .get('/auth/me', authMe)
    .route(PLUGINS_API_BASE_PATH, createPluginRoutes(pluginManager))
    .get('/api/client-settings', getClientSettings)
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
    .get('/api/upstream-metrics/series', zValidator('query', upstreamMetricSeriesQuery), upstreamMetricSeries)
    .post('/api/upstream-metrics/resets', zValidator('json', upstreamMetricResetsBody), upstreamMetricResets)
    .get('/api/user-quotas', listUserQuotas)
    .get('/api/models', zValidator('query', modelsQuery), controlPlaneModels)
    .get('/api/upstreams', listUpstreams)
    .get('/api/upstreams/blueprint', adminOnlyMiddleware, getUpstreamBlueprint)
    .post('/api/upstreams/reorder', zValidator('json', reorderUpstreamsBody), reorderUpstreams)
    // Mount dynamic per-kind upstream action dispatch ahead of `/:id` so
    // vendor actions win over parameterized routes while unmatched paths fall through.
    .route(UPSTREAMS_API_BASE_PATH, typedUpstreamActionRoutes)
    .get('/api/upstreams/:id', getUpstream)
    .patch('/api/upstreams/:id', zValidator('json', updateUpstreamBody), updateUpstream)
    .post('/api/upstreams/:id/list-models', fetchSavedModels)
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
    .patch('/api/users/me/email', zValidator('json', updateOwnEmailBody), updateOwnEmail)
    .patch('/api/users/me/password', zValidator('json', changeOwnPasswordBody), changeOwnPassword)
    .get('/api/users/me/passkeys', listOwnPasskeys)
    .post('/api/users/me/passkeys/register/start', startPasskeyRegistration)
    .post('/api/users/me/passkeys/register/finish', zValidator('json', passkeyRegisterFinishBody), finishPasskeyRegistration)
    .patch('/api/users/me/passkeys/:id', zValidator('json', renamePasskeyBody), renameOwnPasskey)
    .delete('/api/users/me/passkeys/:id', deleteOwnPasskey)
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
      .delete('/users/:id/external-identity', releaseRemovedUser)
      .delete('/users/:id/passkeys', deleteUserPasskeys)
      .get('/user-quota-reset-options/:id', listQuotaResetOptions)
      .post('/user-quotas', zValidator('json', createQuotaSchema), createUserQuota)
      .put('/user-quotas/:id', zValidator('json', quotaPolicySchema), updateUserQuota)
      .post('/user-quotas/:id/reset', resetUserQuota)
      .delete('/user-quotas/:id', deleteUserQuota)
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
      .post('/upstreams', dynamicCreateUpstreamBodyValidator, createUpstream)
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
      .get('/site-settings', getSiteSettings)
      .put('/site-settings', zValidator('json', siteSettingsBody), putSiteSettings)
      .get('/single-sign-on', getSingleSignOn)
      .put('/single-sign-on', zValidator('json', singleSignOnSettingsSchema), putSingleSignOn)
      .post('/single-sign-on/test', zValidator('json', singleSignOnTestBody), testSingleSignOn)
      .put('/client-settings/global', zValidator('json', clientSettingsOverridesBody), putGlobalClientSettings)
      .get('/search-config', getWebSearchConfigRoute)
      .put('/search-config', zValidator('json', webSearchConfigSchema), putWebSearchConfigRoute)
      .post('/search-config/test', zValidator('json', webSearchConfigSchema), testWebSearchConfigRoute)
      .get('/export', zValidator('query', exportQuery), exportData)
      .post('/import', zValidator('json', importBody), importData));
};
