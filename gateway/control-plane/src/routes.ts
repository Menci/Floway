import { Hono, type Context, type ExecutionContext, type Next } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { validator } from 'hono/validator';
import type { z } from 'zod';

import { createAccessRecord, deleteAccessRecord, getPermissionsData, listAccessRecords, reorderAccessRecords, resolveAccess, updateAccessRecord } from './access-control/routes.ts';
import { fullUpstreamActionError } from './access-control/upstream-edit.ts';
import { AGENT_SETUP_ROUTE_PATH, agentSetupControlRoutes } from './agent-setup.ts';
import { createKey, deleteKey, listKeys, rotateKey, updateKey } from './api-keys/routes.ts';
import { authLogin, authLogout, authMe } from './auth/routes.ts';
import { getClientSettings, putGlobalClientSettings, putOwnClientSettings } from './client-settings/routes.ts';
import { createDataTransferRoutes } from './data-transfer/routes.ts';
import { dumpRoutes } from './dump.ts';
import { createGroup, deleteGroup, listGroups, setGroupMember, updateGroup } from './groups/routes.ts';
import { createAlias, deleteAlias, listAliases, updateAlias } from './model-aliases/routes.ts';
import { controlPlaneModels } from './models/routes.ts';
import { performanceOverview } from './performance/routes.ts';
import { createPluginRoutes, createPluginSdkRoutes } from './plugins/routes.ts';
import { createProxy, deleteProxy, listAllBackoffs, listProxies, listProxyBackoffs, listProxyOptions, resetProxyBackoffs, testProxy, updateProxy } from './proxies/routes.ts';
import { accessRecordBody, upstreamMetricsQuery, upstreamOptionsQuery, authLoginBody, changeOwnPasswordBody, clientSettingsOverridesBody, updateOwnPreferencesBody, createAliasBody, createGroupBody, createKeyBody, createProxyBody, createUserBody, exportQuery, importBody, modelsQuery, performanceQuery, proxyOptionsQuery, resetBackoffBody, reorderAccessRecordsBody, reorderUpstreamsBody, resolveAccessBody, rotateKeyBody, siteSettingsBody, testProxyBody, tokenUsageOverviewQuery, tokenUsageQuery, updateAliasBody, updateGroupBody, updateKeyBody, updateProxyBody, updateUpstreamBody, updateUserBody, webSearchConfigSchema, webSearchUsageQuery } from './schemas.ts';
import { getWebSearchConfigRoute, putWebSearchConfigRoute, testWebSearchConfigRoute } from './search-config/routes.ts';
import { webSearchUsage } from './search-usage/routes.ts';
import { isRecord } from './shared/field-validators.ts';
import { saveUpstream } from './shared/save-upstreams.ts';
import { getSiteSettings, putSiteSettings } from './site-settings/routes.ts';
import { tokenUsageOverview } from './token-usage/overview.ts';
import { tokenUsage } from './token-usage/routes.ts';
import { upstreamMetrics } from './upstream-metrics/routes.ts';
import { fetchSavedModels } from './upstreams/models.ts';
import { createUpstreamRouteHandlers } from './upstreams/routes.ts';
import { changeOwnPassword, createUser, deleteUser, getUserDirectory, listUsers, updateOwnPreferences, updateUser } from './users/routes.ts';
import { initPluginManager, PluginManager } from '@floway-dev/gateway-plugins';
import { type AuthedContext, type AuthVars, controlPlaneAuthMiddleware, gatewayRuntimeBindingsFromContext, getRuntimeInfo, internalErrorResponse, userFromContext, zValidator } from '@floway-dev/gateway-runtime';
import {
  createUpstreamControlPlaneRegistry,
  validateCreateUpstreamBody,
  type AnyUpstreamControlPlaneRegistration,
  type CreateUpstreamBodySchema,
  type MergeUpstreamControlPlaneRoutesSchema,
  type UpstreamControlPlaneRegistry,
  type UpstreamControlPlaneRouteDeps,
} from '@floway-dev/upstream-control-plane';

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

// Dispatches `/api/upstreams/:kind/*` dynamically from a cache invalidated on
// `registry.getVersion()` changes so plugin-provided and plugin-overridden
// action routes take effect immediately while retaining static RPC route types.
const createDynamicUpstreamActionRoutes = <Registrations extends readonly AnyUpstreamControlPlaneRegistration[]>(
  registry: UpstreamControlPlaneRegistry<Registrations>,
  routeDeps: UpstreamControlPlaneRouteDeps,
) => {
  const actionRouteCache = new Map<string, Hono<{ Variables: AuthVars }>>();
  let actionRouteCacheVersion = -1;
  const forwardedAuthVars = new WeakMap<Request, AuthVars>();
  const unmatchedActionRequests = new WeakSet<Request>();

  const getOrCreateUpstreamActionApp = (kind: string): Hono<{ Variables: AuthVars }> | null => {
    if (!registry.has(kind)) return null;
    const registration = registry.get(kind);
    if (registration.createRoutes === undefined) return null;

    const version = registry.getVersion();
    if (version !== actionRouteCacheVersion) {
      actionRouteCache.clear();
      actionRouteCacheVersion = version;
    }

    const cached = actionRouteCache.get(kind);
    if (cached !== undefined) return cached;

    const subApp = new Hono<{ Variables: AuthVars }>()
      .onError(controlPlaneOnError)
      .notFound(subC => {
        unmatchedActionRequests.add(subC.req.raw);
        return subC.body(null, 404);
      })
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
      .route(`/api/upstreams/${kind}`, registration.createRoutes(routeDeps));

    actionRouteCache.set(kind, subApp);
    return subApp;
  };

  const upstreamActionRoutes = new Hono<{ Variables: AuthVars }>()
    .use('/:kind/*', async (c, next) => {
      const kind = c.req.param('kind');
      if (c.req.path === `/api/upstreams/${kind}`) {
        await next();
        return;
      }

      const subApp = getOrCreateUpstreamActionApp(kind);
      if (subApp === null) {
        await next();
        return;
      }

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

      let response: Response;
      let unmatched = false;
      try {
        response = await subApp.fetch(c.req.raw, c.env, executionCtx);
        unmatched = unmatchedActionRequests.delete(c.req.raw);
      } finally {
        forwardedAuthVars.delete(c.req.raw);
        unmatchedActionRequests.delete(c.req.raw);
      }

      if (unmatched) {
        await next();
        return;
      }
      return response;
    });

  return upstreamActionRoutes as unknown as Hono<
    { Variables: AuthVars },
    MergeUpstreamControlPlaneRoutesSchema<Registrations>,
    '/'
  >;
};

// Builds the control-plane route tree for an arbitrary tuple of upstream
// control-plane registrations. Chained route registration flows every core path
// and every registration's `/api/upstreams/<kind>/*` sub-app schema into the
// returned Hono type so RPC clients retain full path/method/payload inference
// without enumerating vendors inside `@floway-dev/gateway-control-plane`.
export const createControlPlaneRoutes = <const Registrations extends readonly AnyUpstreamControlPlaneRegistration[]>(
  registrations: Registrations,
) => {
  const registry = createUpstreamControlPlaneRegistry(registrations);
  const pluginManager = new PluginManager(registry);
  initPluginManager(pluginManager);

  const dynamicCreateUpstreamBodyValidator = validator(
    'json',
    async (rawBody: z.input<CreateUpstreamBodySchema<Registrations>>, c) => {
      if (isRecord(rawBody) && typeof rawBody.kind === 'string') {
        await pluginManager.ensureKindsActive([rawBody.kind], () => gatewayRuntimeBindingsFromContext(c));
      }
      const result = validateCreateUpstreamBody(registry, rawBody);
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
  } = createUpstreamRouteHandlers(registry);
  const { exportData, importData } = createDataTransferRoutes(registry, pluginManager);
  const typedUpstreamActionRoutes = createDynamicUpstreamActionRoutes(registry, {
    saveUpstream,
    fullUpstreamActionError,
  });

  return new Hono<{ Variables: AuthVars }>()
    .get('/api/health', c => c.json({ status: 'ok', service: 'floway' }))
    .get('/favicon.ico', () => new Response(null, { status: 204 }))
    .post('/auth/login', zValidator('json', authLoginBody), authLogin)
    // Public read: the sign-in page renders the site name before authentication.
    .get('/api/site-settings', getSiteSettings)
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
    .get('/api/runtime-info', c => c.json(getRuntimeInfo(c.req.raw)))
    .route('/api/plugins', createPluginRoutes(pluginManager))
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
    .get('/api/models', zValidator('query', modelsQuery), controlPlaneModels)
    .get('/api/upstreams', listUpstreams)
    .get('/api/upstreams/blueprint', adminOnlyMiddleware, getUpstreamBlueprint)
    .post('/api/upstreams/reorder', zValidator('json', reorderUpstreamsBody), reorderUpstreams)
    // Mount dynamic per-kind upstream action dispatch ahead of `/:id` so
    // vendor actions win over parameterized routes while unmatched paths fall through.
    .route('/api/upstreams', typedUpstreamActionRoutes)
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
      .put('/site-settings', zValidator('json', siteSettingsBody), putSiteSettings)
      .put('/client-settings/global', zValidator('json', clientSettingsOverridesBody), putGlobalClientSettings)
      .get('/search-config', getWebSearchConfigRoute)
      .put('/search-config', zValidator('json', webSearchConfigSchema), putWebSearchConfigRoute)
      .post('/search-config/test', zValidator('json', webSearchConfigSchema), testWebSearchConfigRoute)
      .get('/export', zValidator('query', exportQuery), exportData)
      .post('/import', zValidator('json', importBody), importData));
};
