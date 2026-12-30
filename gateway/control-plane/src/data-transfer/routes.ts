// Data transfer routes — export/import operator-managed database data as JSON.
//
// Ephemeral stored OpenAI Responses state is omitted from exports and cleared on
// replace imports; clients can regenerate it through normal OpenAI Responses use.
//
// The export contains all persisted authentication material, including raw API
// keys and server secrets, user password hashes, provider tokens, and
// credential-bearing proxy URIs. The endpoint is admin-only; handle the file
// with the same care as a DB backup.

import type { Context } from 'hono';

import { EXPORT_VERSION, type exportQuery, type importBody } from '../schemas.ts';
import { saveUpstream } from '../shared/save-upstreams.ts';
import { serializeUpstreamForExport } from '../upstreams/serialize.ts';
import { parseImportData, type ImportedUpstream, type SerializedProxy } from './import-schema.ts';
import type { AccessRecordInput } from '@floway-dev/gateway-access-control';
import type {
  UpstreamMetricRecord,
  PerformanceMetricsRecord,
  UsageRecord,
  WebSearchUsageRecord,
} from '@floway-dev/gateway-contracts';
import { notifyDisabledBestEffort } from '@floway-dev/gateway-dump';
import type { PluginManager } from '@floway-dev/gateway-plugins';
import { groupNameKey, getRepo } from '@floway-dev/gateway-repo';
import type { ApiKey, ClientSettingsRecord, ExternalIdentity, Group, Passkey, QuotaRecord, SingleSignOnSettings, SiteSettings, StoredUpstreamRecord, UsageSettlement, User, UserPreferencesRepo } from '@floway-dev/gateway-repo';
import {
  backgroundSchedulerFromContext,
  gatewayRuntimeBindingsFromContext,
  getRuntimeLocation,
  type CtxWithJson,
  type CtxWithQuery,
} from '@floway-dev/gateway-runtime';
import type { WebSearchConfig } from '@floway-dev/gateway-web-search';
import { parseWebSearchConfigDefault, parseWebSearchConfigStrict } from '@floway-dev/gateway-web-search';
import { DIRECT_FALLBACK_IDS, type UpstreamRecord } from '@floway-dev/upstream';
import type {
  AnyUpstreamControlPlaneRegistration,
  FullSerializedForUpstreams,
  UpstreamControlPlaneRegistry,
} from '@floway-dev/upstream-control-plane';

interface ExportPayload<SerializedUpstream> {
  version: typeof EXPORT_VERSION;
  exportedAt: string;
  data: {
    users: User[];
    externalIdentities: ExternalIdentity[];
    passkeys: Passkey[];
    userPreferences: Awaited<ReturnType<UserPreferencesRepo['listAll']>>;
    userQuotas: QuotaRecord[];
    groups: Array<Group & { memberIds: number[] }>;
    accessRecords: AccessRecordInput[];
    apiKeys: ApiKey[];
    upstreams: SerializedUpstream[];
    proxies: SerializedProxy[];
    usage: UsageRecord[];
    usageSettlements: UsageSettlement[];
    searchUsage: WebSearchUsageRecord[];
    upstreamMetrics: UpstreamMetricRecord[];
    performance?: PerformanceMetricsRecord[];
    performanceIncluded: boolean;
    searchConfig: WebSearchConfig;
    siteSettings: SiteSettings;
    singleSignOn: SingleSignOnSettings;
    clientSettings: ClientSettingsRecord[];
  };
}

const validateApiKeyIdentities = (records: readonly ApiKey[], existing: readonly ApiKey[], mode: 'merge' | 'replace'): string | null => {
  const ids = new Map<string, number>();
  const rawKeys = new Map<string, string>();
  const serverSecrets = new Map<string, string>();

  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    const existingIdIndex = ids.get(record.id);
    if (existingIdIndex !== undefined) return `duplicate apiKeys id ${record.id} at indexes ${existingIdIndex} and ${i}`;
    ids.set(record.id, i);

    const existingRawKeyId = rawKeys.get(record.key);
    if (existingRawKeyId !== undefined) return `duplicate apiKeys raw key used by ${existingRawKeyId} and ${record.id}`;
    rawKeys.set(record.key, record.id);

    const existingServerSecretId = serverSecrets.get(record.serverSecret);
    if (existingServerSecretId !== undefined) return `duplicate apiKeys server secret used by ${existingServerSecretId} and ${record.id}`;
    serverSecrets.set(record.serverSecret, record.id);
  }

  if (mode === 'merge') {
    const existingRawKeys = new Map(existing.map(record => [record.key, record.id]));
    const existingServerSecrets = new Map(existing.map(record => [record.serverSecret, record.id]));
    for (const record of records) {
      const existingId = existingRawKeys.get(record.key);
      if (existingId !== undefined && existingId !== record.id) {
        return `apiKeys raw key for ${record.id} conflicts with existing api key ${existingId}`;
      }
      const existingServerSecretId = existingServerSecrets.get(record.serverSecret);
      if (existingServerSecretId !== undefined && existingServerSecretId !== record.id) {
        return `apiKeys server secret for ${record.id} conflicts with existing api key ${existingServerSecretId}`;
      }
    }
  }

  return null;
};

// A merge overwrites users by id, and ids are only meaningful within one
// deployment's history. An id that is bound differently on the two sides
// therefore names two different people, and merging them would let one sign in
// to the other's account.
const validateExternalIdentityMerge = (
  users: readonly User[],
  identities: readonly ExternalIdentity[],
  existingUsers: readonly User[],
  existingIdentities: readonly ExternalIdentity[],
): string | null => {
  const existingUserIds = new Set(existingUsers.map(user => user.id));
  const existingByUserId = new Map(existingIdentities.map(identity => [identity.userId, identity]));
  const importedByUserId = new Map(identities.map(identity => [identity.userId, identity]));
  for (const { id } of users) {
    if (!existingUserIds.has(id)) continue;
    const existing = existingByUserId.get(id);
    const imported = importedByUserId.get(id);
    if (existing?.issuer !== imported?.issuer || existing?.subject !== imported?.subject) {
      return `user ${id} is bound to a different external identity in this deployment`;
    }
  }
  for (const imported of identities) {
    const existing = existingIdentities.find(({ issuer, subject }) => issuer === imported.issuer && subject === imported.subject);
    if (existing !== undefined && existing.userId !== imported.userId) {
      return `the external identity of user ${imported.userId} already belongs to user ${existing.userId} in this deployment`;
    }
  }
  return null;
};

const validatePasskeyMerge = (
  passkeys: readonly Passkey[],
  existingPasskeys: readonly Passkey[],
): string | null => {
  const existingById = new Map(existingPasskeys.map(passkey => [passkey.id, passkey]));
  for (const imported of passkeys) {
    const existing = existingById.get(imported.id);
    if (existing !== undefined && existing.userId !== imported.userId) {
      return `passkey ${imported.id} already belongs to user ${existing.userId} in this deployment`;
    }
  }
  return null;
};

// Every fallback must resolve in the post-import catalog. Merge mode may refer
// to an existing local proxy; replace mode may only refer to imported proxies
// and the built-in direct transports because it clears the proxy repository.
const validateProxyFallbackReferences = (
  upstreams: readonly UpstreamRecord[],
  proxies: readonly SerializedProxy[],
  existingProxyIds: readonly string[],
): string | null => {
  const knownIds = new Set<string>(proxies.map(proxy => proxy.id));
  for (const id of existingProxyIds) knownIds.add(id);
  for (const id of DIRECT_FALLBACK_IDS) knownIds.add(id);
  for (const upstream of upstreams) {
    for (const ref of upstream.proxyFallbackList) {
      if (!knownIds.has(ref.id)) return `upstream ${upstream.id} references unknown proxy ${ref.id}`;
    }
  }
  return null;
};

const normalizeUpstreamOrder = (upstreams: readonly ImportedUpstream[]): ImportedUpstream[] => upstreams
  .toSorted((left, right) => left.record.sortOrder - right.record.sortOrder || left.record.createdAt.localeCompare(right.record.createdAt) || left.record.id.localeCompare(right.record.id))
  .map((entry, sortOrder) => ({ ...entry, record: { ...entry.record, sortOrder } }));

export const createDataTransferRoutes = <Registrations extends readonly AnyUpstreamControlPlaneRegistration[]>(
  registry: UpstreamControlPlaneRegistry<Registrations>,
  pluginManager: PluginManager,
) => {
  const withKindLease = <T>(
    c: Context,
    kind: string,
    fn: () => Promise<T>,
  ): Promise<T> =>
    pluginManager.withPluginLease(
      { upstreams: [kind] },
      () => gatewayRuntimeBindingsFromContext(c),
      fn,
    );

  const withKindForContext = (c: Context) =>
    <T>(kind: string, fn: () => Promise<T>): Promise<T> => withKindLease(c, kind, fn);

  const exportData = async (c: CtxWithQuery<typeof exportQuery>) => {
    const repo = getRepo();
    const includePerformance = c.req.valid('query').include_performance === '1';
    const memberships = await repo.groups.listMemberships();

    const [users, externalIdentities, passkeys, userPreferences, userQuotas, groups, accessRecords, apiKeys, usage, usageSettlements, webSearchUsage, upstreamMetrics, performance, rawWebSearchConfig, upstreams, proxies, siteSettings, singleSignOn, clientSettings] = await Promise.all([
      repo.users.listIncludingDeleted(),
      repo.externalIdentities.listAll(),
      repo.passkeys.listAll(),
      repo.userPreferences.listAll(),
      repo.userQuotas.list(),
      repo.groups.listIncludingDeleted(),
      repo.accessRecords.list(),
      repo.apiKeys.listIncludingDeleted(),
      repo.usage.listAll(),
      repo.usage.listSettlements(),
      repo.webSearchUsage.listAll(),
      repo.upstreamMetrics.listAll(),
      includePerformance ? repo.performance.listAll() : Promise.resolve([]),
      repo.webSearchConfig.get(),
      repo.upstreams.list(),
      repo.proxies.list(),
      repo.siteSettings.get(),
      repo.singleSignOn.get(),
      repo.clientSettings.listAll(),
    ]);

    const activeUserIds = new Set(users.filter(user => user.deletedAt === null).map(user => user.id));
    const manualModelsByUpstream = await repo.upstreamModels.listManualModelsByUpstreams(
      upstreams.map(u => u.id),
    );

    const upstreamsByKind = new Map<string, Array<{ readonly index: number; readonly upstream: StoredUpstreamRecord }>>();
    for (let index = 0; index < upstreams.length; index++) {
      const upstream = upstreams[index]!;
      let bucket = upstreamsByKind.get(upstream.kind);
      if (bucket === undefined) {
        bucket = [];
        upstreamsByKind.set(upstream.kind, bucket);
      }
      bucket.push({ index, upstream });
    }

    const serializedUpstreams = new Array<FullSerializedForUpstreams<Registrations>>(upstreams.length);
    for (const [kind, entries] of upstreamsByKind) {
      await withKindLease(c, kind, async () => {
        for (const { index, upstream } of entries) {
          serializedUpstreams[index] = serializeUpstreamForExport(
            registry,
            upstream,
            manualModelsByUpstream.get(upstream.id)!,
          );
        }
      });
    }

    const payload: ExportPayload<FullSerializedForUpstreams<Registrations>> = {
      version: EXPORT_VERSION,
      exportedAt: new Date().toISOString(),
      data: {
        users,
        externalIdentities,
        passkeys,
        userPreferences,
        userQuotas: userQuotas.filter(quota => activeUserIds.has(quota.userId)).map(({ revision: _revision, ...quota }) => quota),
        groups: groups.map(group => ({ ...group, memberIds: memberships.get(group.id) ?? [] })),
        accessRecords: accessRecords.map(({ principal, scope, sortOrder, values }) => ({ principal, scope, sortOrder, values })),
        apiKeys,
        upstreams: serializedUpstreams,
        proxies: proxies.map(proxy => ({ id: proxy.id, name: proxy.name, url: proxy.url, dial_timeout_seconds: proxy.dialTimeoutSeconds })),
        usage,
        usageSettlements,
        searchUsage: webSearchUsage,
        upstreamMetrics,
        performanceIncluded: includePerformance,
        searchConfig: rawWebSearchConfig === null ? parseWebSearchConfigDefault() : parseWebSearchConfigStrict(rawWebSearchConfig),
        siteSettings,
        singleSignOn,
        clientSettings,
      },
    };
    if (includePerformance) payload.data.performance = performance;

    return c.json(payload);
  };

  const importData = async (c: CtxWithJson<typeof importBody>) => {
    const { mode, data: rawData } = c.req.valid('json');
    const withUpstreamKind = withKindForContext(c);
    const parsed = await parseImportData(rawData, registry, withUpstreamKind);
    if (parsed.type === 'invalid') return c.json({ error: parsed.error }, 400);
    const { users, externalIdentities, passkeys, userPreferences, userQuotas, groups, accessRecords, apiKeys, upstreams, proxies, usage, usageSettlements, searchUsage, upstreamMetrics, performance, performanceIncluded, searchConfig, siteSettings, singleSignOn, clientSettings } = parsed.data;

    const repo = getRepo();
    // Merge mode needs each key's prior dump policy to identify transitions that
    // must disconnect live subscribers after the replacement row is stored.
    const preImportKeys = await repo.apiKeys.listIncludingDeleted();
    const apiKeyIdentityError = validateApiKeyIdentities(apiKeys, mode === 'merge' ? preImportKeys : [], mode);
    if (apiKeyIdentityError) return c.json({ error: `invalid apiKeys: ${apiKeyIdentityError}` }, 400);
    if (mode === 'merge') {
      const [existingUsers, existingIdentities, existingPasskeys] = await Promise.all([
        repo.users.listIncludingDeleted(),
        repo.externalIdentities.listAll(),
        repo.passkeys.listAll(),
      ]);
      const identityError = validateExternalIdentityMerge(users, externalIdentities, existingUsers, existingIdentities);
      if (identityError) return c.json({ error: `invalid externalIdentities: ${identityError}` }, 400);
      const passkeyError = validatePasskeyMerge(passkeys, existingPasskeys);
      if (passkeyError) return c.json({ error: `invalid passkeys: ${passkeyError}` }, 400);
    }
    const importedUserIds = new Set(users.map(user => user.id));
    const retainedUsers = mode === 'merge' ? (await repo.users.list()).filter(user => !importedUserIds.has(user.id)) : [];
    const userEmails = new Map<string, number>();
    for (const user of [...retainedUsers, ...users]) {
      if (user.deletedAt !== null || user.email === null) continue;
      const key = user.email.toLowerCase();
      const previousId = userEmails.get(key);
      if (previousId !== undefined) return c.json({ error: `invalid users: active user emails conflict for ids ${previousId} and ${user.id}` }, 400);
      userEmails.set(key, user.id);
    }
    const importedGroupIds = new Set(groups.map(group => group.id));
    const retainedGroups = mode === 'merge' ? (await repo.groups.list()).filter(group => !importedGroupIds.has(group.id)) : [];
    const groupNames = new Map<string, number>();
    for (const group of [...retainedGroups, ...groups]) {
      if (group.deletedAt !== null) continue;
      const key = groupNameKey(group.name);
      const previousId = groupNames.get(key);
      if (previousId !== undefined) return c.json({ error: `invalid groups: active group names conflict for ids ${previousId} and ${group.id}` }, 400);
      groupNames.set(key, group.id);
    }
    const preImportRetentionById = new Map<string, number | null>(preImportKeys.map(key => [key.id, key.dumpRetentionSeconds]));

    const existingProxyIdsForRefs = mode === 'merge' ? (await repo.proxies.list()).map(proxy => proxy.id) : [];
    const fallbackRefError = validateProxyFallbackReferences(upstreams.map(entry => entry.record), proxies, existingProxyIdsForRefs);
    if (fallbackRefError) return c.json({ error: `invalid upstreams: ${fallbackRefError}` }, 400);
    const importedUpstreamIds = new Set(upstreams.map(entry => entry.record.id));
    const retainedUpstreams = mode === 'merge'
      ? (await repo.upstreams.list())
          .filter(upstream => !importedUpstreamIds.has(upstream.id))
          .map(record => ({ record }))
      : [];
    const normalizedUpstreams = normalizeUpstreamOrder([...retainedUpstreams, ...upstreams]);

    const previousQuotas = mode === 'merge' && userQuotas.length > 0 ? await repo.userQuotas.list() : [];
    const quotaById = new Map(previousQuotas.map(quota => [quota.id, quota]));
    const quotaByScope = new Map(previousQuotas.map(quota => [JSON.stringify([quota.userId, quota.upstreamId]), quota]));
    for (const quota of userQuotas) {
      const previous = quotaById.get(quota.id);
      if (previous && (previous.userId !== quota.userId || previous.upstreamId !== quota.upstreamId)) {
        return c.json({ error: 'invalid userQuotas: quota id belongs to another scope' }, 400);
      }
    }

    if (mode === 'replace') {
      for (const key of preImportKeys) await notifyDisabledBestEffort(key.id, 'replace-mode import');

      // D1 does not expose a transaction spanning these repositories. Complete
      // validation therefore happens before this delete wave; a storage failure
      // after it begins can still leave a partially restored deployment. Users
      // and their external identities are replaced, and sessions are cleared,
      // in one atomic batch inside `restoreUsers` below.
      const deletes: Promise<unknown>[] = [
        repo.userQuotas.deleteAll(),
        repo.apiKeys.deleteAll(),
        repo.usage.deleteAll(),
        repo.webSearchUsage.deleteAll(),
        repo.upstreamMetrics.deleteAll(),
        repo.upstreams.deleteAll(),
        repo.proxies.deleteAll(),
        repo.openaiResponsesSnapshots.deleteAll(),
        repo.openaiResponsesItems.deleteAll(),
        repo.userPreferences.deleteAll(),
        repo.clientSettings.deleteAll(),
        repo.accessRecords.deleteAll(),
        repo.groups.deleteAll(),
      ];
      if (performanceIncluded) deletes.push(repo.performance.deleteAll());
      await Promise.all(deletes);
    }

    // Users precede their API keys, and proxies precede upstream fallback refs.
    await repo.restoreUsers({ mode, users, externalIdentities, passkeys });
    if (mode === 'merge') {
      for (const user of users) {
        if (user.deletedAt !== null) await repo.userQuotas.deleteByUserId(user.id);
      }
    }
    for (const quota of userQuotas) {
      let previous = quotaByScope.get(JSON.stringify([quota.userId, quota.upstreamId]));
      let saved = false;
      for (let attempt = 0; attempt < 100; attempt++) {
        saved = previous === undefined
          ? await repo.userQuotas.insert(quota)
          : await repo.userQuotas.replaceIfCurrent([{ ...quota, id: previous.id, revision: previous.revision }]);
        if (saved) break;
        // A settlement can advance the revision during import. The scoped
        // lookup also includes the user's total, which must stay separate.
        const candidates = await repo.userQuotas.list(quota.userId, quota.upstreamId);
        previous = candidates.find(row => row.upstreamId === quota.upstreamId);
        if (previous === undefined) break;
      }
      if (!saved) return c.json({ error: 'Quota changed while restoring the backup' }, 409);
    }
    for (const { userId, preferences } of userPreferences) await repo.userPreferences.save(userId, preferences);
    await repo.groups.restore(groups);
    for (const record of accessRecords) await repo.accessRecords.save(record);
    for (const proxy of proxies) {
      await repo.proxies.save({
        id: proxy.id,
        name: proxy.name,
        url: proxy.url,
        dialTimeoutSeconds: proxy.dial_timeout_seconds,
      });
    }
    for (const key of apiKeys) {
      const previous = preImportRetentionById.get(key.id) ?? null;
      await repo.apiKeys.save(key);
      if (mode === 'merge' && key.dumpRetentionSeconds === null && previous !== null) {
        await notifyDisabledBestEffort(key.id, 'merge-mode retention disable');
      }
    }
    for (const record of usage) await repo.usage.set(record);
    for (const settlement of usageSettlements) await repo.usage.setSettlement(settlement);
    for (const record of searchUsage) await repo.webSearchUsage.set(record);
    for (const record of upstreamMetrics) await repo.upstreamMetrics.set(record);
    const refreshContext = {
      runtimeLocation: getRuntimeLocation(c.req.raw),
      scheduler: backgroundSchedulerFromContext(c),
    };
    const upstreamsByKind = new Map<string, ImportedUpstream[]>();
    for (const entry of normalizedUpstreams) {
      let bucket = upstreamsByKind.get(entry.record.kind);
      if (bucket === undefined) {
        bucket = [];
        upstreamsByKind.set(entry.record.kind, bucket);
      }
      bucket.push(entry);
    }
    for (const [kind, entries] of upstreamsByKind) {
      await withKindLease(c, kind, async () => {
        for (const entry of entries) {
          await saveUpstream({
            previous: await repo.upstreams.getById(entry.record.id),
            next: entry.record,
            ...(entry.manualModels !== undefined ? { manualModels: entry.manualModels } : {}),
            refreshContext,
          }, withUpstreamKind);
        }
      });
    }
    for (const record of performance) await repo.performance.set(record);
    await repo.siteSettings.save(siteSettings);
    await repo.singleSignOn.save(singleSignOn);
    for (const record of clientSettings) await repo.clientSettings.save(record.scope, record.scopeId, record.settings);
    await repo.webSearchConfig.save(searchConfig);

    return c.json({
      ok: true,
      imported: {
        users: users.length,
        externalIdentities: externalIdentities.length,
        passkeys: passkeys.length,
        userPreferences: userPreferences.length,
        groups: groups.length,
        accessRecords: accessRecords.length,
        apiKeys: apiKeys.length,
        upstreams: upstreams.length,
        proxies: proxies.length,
        usage: usage.length,
        searchUsage: searchUsage.length,
        upstreamMetrics: upstreamMetrics.length,
        performance: performance.length,
      },
    });
  };

  return { exportData, importData };
};
