import type { WithUpstreamKind } from '@floway-dev/gateway-catalog';
import { createPerRequestFetcher } from '@floway-dev/gateway-dial';
import { getRepo, type StoredUpstreamRecord } from '@floway-dev/gateway-repo';
import { createUpstreamRuntimeRepo, upstreamRegistry, type UpstreamKind } from '@floway-dev/upstream';

export const runUpstreamScheduledTasks = async (
  runtimeLocation: string | null,
  withUpstreamKind?: WithUpstreamKind,
): Promise<void> => {
  const repo = getRepo();
  const runtimeRepo = createUpstreamRuntimeRepo(repo);
  const upstreams = await repo.upstreams.list();
  const failures: Error[] = [];

  const runRecord = async (record: StoredUpstreamRecord): Promise<void> => {
    const runScheduledTask = upstreamRegistry.find(record.kind)?.runScheduledTask;
    if (runScheduledTask === undefined || !record.enabled || !record.usageRefreshIntervalMinutes) return;
    try {
      await runScheduledTask(record, {
        fetcher: async fresh => (await createPerRequestFetcher(runtimeLocation, [fresh], repo))(fresh.id),
        repo: runtimeRepo,
      });
    } catch (cause) {
      failures.push(new Error(`Scheduled upstream task failed for ${record.id}`, { cause }));
    }
  };

  if (withUpstreamKind === undefined) {
    await Promise.all(upstreams.map(runRecord));
  } else {
    const byKind = new Map<UpstreamKind, StoredUpstreamRecord[]>();
    for (const record of upstreams) {
      if (!record.enabled || !record.usageRefreshIntervalMinutes) continue;
      let bucket = byKind.get(record.kind);
      if (bucket === undefined) {
        bucket = [];
        byKind.set(record.kind, bucket);
      }
      bucket.push(record);
    }
    for (const [kind, records] of byKind) {
      await withUpstreamKind(kind, async () => {
        await Promise.all(records.map(runRecord));
      });
    }
  }

  if (failures.length > 0) throw new AggregateError(failures, 'Upstream scheduled tasks failed');
};
