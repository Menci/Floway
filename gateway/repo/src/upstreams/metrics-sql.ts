import type { UpstreamMetricsRepo } from '../types.ts';
import type { UpstreamMetricRecord } from '@floway-dev/gateway-contracts';
import type { SqlDatabase } from '@floway-dev/platform';
import { normalizeUpstreamMetricIdentity, type UpstreamMetricIdentity, type UpstreamMetricLabels } from '@floway-dev/upstream-shared';

export const UPSTREAM_METRICS_INTERVAL_MS = 60_000;
const columns = 'upstream_id AS upstreamId, metric_name AS name, metric_labels AS labelsJson, timestamp, value';
type SqlUpstreamMetricRecord = Omit<UpstreamMetricRecord, 'labels'> & { labelsJson: string };

const encodeIdentity = ({ name, labels }: UpstreamMetricIdentity) => {
  const normalized = normalizeUpstreamMetricIdentity(name, labels);
  return { name: normalized.name, labelsJson: JSON.stringify(normalized.labels) };
};

const decodeRecords = (records: SqlUpstreamMetricRecord[]): UpstreamMetricRecord[] => records.map(({ labelsJson, ...record }) => ({
  ...record,
  ...normalizeUpstreamMetricIdentity(record.name, JSON.parse(labelsJson) as UpstreamMetricLabels),
}));

export class SqlUpstreamMetricsRepo implements UpstreamMetricsRepo {
  constructor(private db: SqlDatabase) {}

  async record(record: UpstreamMetricRecord): Promise<void> {
    const identity = encodeIdentity(record);
    // Every observation is a gauge sample, unchanged values included: a sample
    // records that the value was observed, which a change log cannot express.
    // Each bucket keeps its latest sample, so a delayed observation can still
    // fill an older minute without replacing a newer sample from that minute.
    await this.db.prepare(`
      INSERT INTO upstream_metrics (upstream_id, metric_name, metric_labels, bucket, timestamp, value)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (upstream_id, metric_name, metric_labels, bucket) DO UPDATE SET
        timestamp = excluded.timestamp, value = excluded.value
      WHERE excluded.timestamp >= upstream_metrics.timestamp
    `).bind(record.upstreamId, identity.name, identity.labelsJson, Math.floor(record.timestamp / UPSTREAM_METRICS_INTERVAL_MS), record.timestamp, record.value).run();
  }

  async listAll(): Promise<UpstreamMetricRecord[]> {
    const { results } = await this.db.prepare(`SELECT ${columns} FROM upstream_metrics ORDER BY timestamp, upstreamId, name, labelsJson`).all<SqlUpstreamMetricRecord>();
    return decodeRecords(results);
  }

  async set(record: UpstreamMetricRecord): Promise<void> {
    const identity = encodeIdentity(record);
    await this.db.prepare(`
      INSERT INTO upstream_metrics (upstream_id, metric_name, metric_labels, bucket, timestamp, value)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (upstream_id, metric_name, metric_labels, bucket) DO UPDATE SET
        timestamp = excluded.timestamp, value = excluded.value
    `).bind(record.upstreamId, identity.name, identity.labelsJson, Math.floor(record.timestamp / UPSTREAM_METRICS_INTERVAL_MS), record.timestamp, record.value).run();
  }

  async deleteAll(): Promise<void> {
    await this.db.prepare('DELETE FROM upstream_metrics').run();
  }

  async query(upstreamId: string, start: number, end: number, step: number): Promise<UpstreamMetricRecord[]> {
    const { results } = await this.db.prepare(`
      SELECT upstreamId, name, labelsJson, timestamp, value FROM (
        SELECT ${columns}, ROW_NUMBER() OVER (
          PARTITION BY metric_name, metric_labels, CAST((timestamp - ?) / ? AS INTEGER) ORDER BY timestamp DESC
        ) AS recency
        FROM upstream_metrics
        WHERE timestamp >= ? AND timestamp < ? AND upstream_id = ?
      )
      WHERE recency = 1
      ORDER BY timestamp, upstreamId, name, labelsJson
    `).bind(start, step, start, end, upstreamId).all<SqlUpstreamMetricRecord>();
    return decodeRecords(results);
  }

  async latestPerSeries(upstreamId: string, before: number): Promise<UpstreamMetricRecord[]> {
    const { results } = await this.db.prepare(`
      SELECT ${columns} FROM upstream_metrics JOIN (
        SELECT upstream_id, metric_name, metric_labels, MAX(timestamp) AS timestamp
        FROM upstream_metrics WHERE upstream_id = ? AND timestamp < ?
        GROUP BY upstream_id, metric_name, metric_labels
      ) USING (upstream_id, metric_name, metric_labels, timestamp)
      ORDER BY metric_name, metric_labels
    `).bind(upstreamId, before).all<SqlUpstreamMetricRecord>();
    return decodeRecords(results);
  }

  async resetStarts(
    upstreamId: string, identity: UpstreamMetricIdentity, full: 0 | 100 | UpstreamMetricIdentity,
    before: number, from: number | undefined, limit: number, order: 'asc' | 'desc' = from === undefined ? 'desc' : 'asc',
  ): Promise<number[]> {
    const metric = encodeIdentity(identity);
    const allowance = typeof full === 'number' ? null : encodeIdentity(full);
    const refill = full === 0 ? 'sample.value = 0 AND prior.value > 0'
      : full === 100 ? 'sample.value = 100 AND prior.value < 100'
        : `sample.value > prior.value AND EXISTS (
            SELECT 1 FROM upstream_metrics cap JOIN upstream_metrics old_cap USING (upstream_id, metric_name, metric_labels)
            WHERE cap.upstream_id = sample.upstream_id AND cap.metric_name = ? AND cap.metric_labels = ?
              AND cap.timestamp = sample.timestamp AND cap.value > 0 AND sample.value = cap.value
              AND old_cap.timestamp = prior.timestamp AND old_cap.value > 0 AND prior.value < old_cap.value
          )`;
    // Seek the immediate predecessor in the series index, even across a page boundary.
    const { results } = await this.db.prepare(`
      SELECT sample.timestamp FROM upstream_metrics sample
      JOIN upstream_metrics prior ON prior.rowid = (
        SELECT rowid FROM upstream_metrics
        WHERE upstream_id = sample.upstream_id AND metric_name = sample.metric_name AND metric_labels = sample.metric_labels
          AND timestamp < sample.timestamp ORDER BY timestamp DESC LIMIT 1
      )
      WHERE sample.upstream_id = ? AND sample.metric_name = ? AND sample.metric_labels = ?
        AND sample.timestamp >= ? AND sample.timestamp < ? AND ${refill}
      ORDER BY sample.timestamp ${order === 'desc' ? 'DESC' : 'ASC'} LIMIT ?
    `).bind(
      upstreamId, metric.name, metric.labelsJson, from ?? Number.MIN_SAFE_INTEGER, before,
      ...(allowance ? [allowance.name, allowance.labelsJson] : []), limit,
    ).all<{ timestamp: number }>();
    return results.map(row => row.timestamp);
  }
}
