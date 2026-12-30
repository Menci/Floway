-- Historical ChatGPT quota window metrics from default x-codex-* response
-- headers (which arrive with x-codex-active-limit: premium or no active-limit
-- header) and unnamed WebSocket codex.rate_limits events were recorded under
-- limit = 'premium' or '' instead of 'codex'. Fold them into the canonical
-- 'codex' series, keeping the latest sample in each minute bucket and
-- preserving an existing 'codex' sample on exact timestamp ties.
INSERT INTO upstream_metrics (
  upstream_id,
  metric_name,
  metric_labels,
  bucket,
  timestamp,
  value
)
SELECT
  upstream_id,
  metric_name,
  target_labels,
  bucket,
  timestamp,
  value
FROM (
  SELECT
    m.upstream_id,
    m.metric_name,
    json_set(m.metric_labels, '$.limit', 'codex') AS target_labels,
    m.bucket,
    m.timestamp,
    m.value,
    ROW_NUMBER() OVER (
      PARTITION BY m.upstream_id, m.metric_name, json_set(m.metric_labels, '$.limit', 'codex'), m.bucket
      ORDER BY m.timestamp DESC, m.metric_labels DESC
    ) AS rn
  FROM upstream_metrics AS m
  WHERE m.upstream_id IN (SELECT id FROM upstreams WHERE kind = 'chatgpt')
    AND m.metric_name = 'quota.window.used_percent'
    AND json_type(m.metric_labels, '$.limit') = 'text'
    AND json_extract(m.metric_labels, '$.limit') IN ('', 'premium')
    AND json_type(m.metric_labels, '$.window_seconds') IN ('integer', 'real')
)
WHERE rn = 1
ON CONFLICT (upstream_id, metric_name, metric_labels, bucket) DO UPDATE SET
  timestamp = excluded.timestamp,
  value = excluded.value
WHERE excluded.timestamp > upstream_metrics.timestamp;

DELETE FROM upstream_metrics
WHERE upstream_id IN (SELECT id FROM upstreams WHERE kind = 'chatgpt')
  AND metric_name = 'quota.window.used_percent'
  AND json_type(metric_labels, '$.limit') = 'text'
  AND json_extract(metric_labels, '$.limit') IN ('', 'premium')
  AND json_type(metric_labels, '$.window_seconds') IN ('integer', 'real');
