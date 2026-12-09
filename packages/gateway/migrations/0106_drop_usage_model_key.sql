-- Drop the redundant `model_key` column from `usage` and `usage_requests`.
-- `model` already records the unprefixed public catalog id for every upstream,
-- matching `performance_summary` (which dropped `model_key` in migration 0050).
--
-- Rows that previously differed only by `model_key` (for example merged Copilot
-- variants sharing one public model id within the same hour and selector) are
-- folded into a single bucket. When merged rows carry mixed or differing
-- `unit_price` snapshots, the latest non-NULL snapshot (by rowid) is retained.
--
-- Fast path vs exact decimal fallback:
-- - `usage` is aggregated in one pass into `usage_new`. Single-row groups keep
--   their exact `quantity` string untouched; colliding groups whose rows are
--   all <= 12-digit ASCII integers with <= 9,000 rows are summed exactly via
--   `TOTAL(...)` (bounded below 9 * 10^15 < 2^53, so IEEE-754 addition is
--   exact and can never raise SQLite's `integer overflow` even when other
--   groups in the same query carry values above 2^63).
-- - Any colliding group containing fractional quantities (such as audio
--   seconds), integers wider than 12 digits, or more than 9,000 rows receives
--   a sentinel tracked by a tiny partial index and is patched via exact
--   base-10^9 decimal arithmetic with an indexed lookup back into `usage`.
-- - Every `CASE ... END` in the `SELECT` list carries an explicit `AS` alias so
--   Wrangler's `unstable_splitSqlQuery` (which fails to close `CASE` blocks
--   followed directly by `,`) splits every statement cleanly.

CREATE TABLE usage_new (
  key_id TEXT NOT NULL,
  model TEXT NOT NULL,
  upstream TEXT,
  hour TEXT NOT NULL,
  pricing_selector TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(pricing_selector) AND json_type(pricing_selector) = 'object'),
  metric TEXT NOT NULL CHECK (length(metric) > 0),
  quantity TEXT NOT NULL CHECK (length(quantity) > 0),
  unit_price TEXT
);

CREATE INDEX _tmp_usage_new_exact_decimal
  ON usage_new (quantity)
  WHERE quantity = '__EXACT_DECIMAL_PENDING__';

INSERT INTO usage_new (
  key_id, model, upstream, hour, pricing_selector, metric, quantity, unit_price
)
SELECT
  key_id,
  model,
  NULLIF(COALESCE(upstream, ''), '') AS upstream,
  hour,
  pricing_selector,
  metric,
  CASE
    WHEN COUNT(*) = 1 THEN MIN(quantity)
    WHEN MAX(quantity GLOB '*[^0-9]*') = 0
      AND MAX(length(quantity)) <= 12
      AND COUNT(*) <= 9000
      THEN CAST(
        CAST(
          TOTAL(
            IIF(
              quantity NOT GLOB '*[^0-9]*' AND length(quantity) <= 12,
              CAST(quantity AS INTEGER),
              0
            )
          ) AS INTEGER
        ) AS TEXT
      )
    ELSE '__EXACT_DECIMAL_PENDING__'
  END AS quantity,
  CASE
    WHEN COUNT(*) = 1 THEN MIN(unit_price)
    ELSE substr(
      MAX(IIF(unit_price IS NOT NULL, printf('%020d', rowid) || unit_price, NULL)),
      21
    )
  END AS unit_price
FROM usage
GROUP BY key_id, model, COALESCE(upstream, ''), hour, pricing_selector, metric;

WITH RECURSIVE
colliding_groups AS MATERIALIZED (
  SELECT
    rowid AS target_rowid,
    key_id,
    model,
    COALESCE(upstream, '') AS upstream_key,
    hour,
    pricing_selector,
    metric
  FROM usage_new
  WHERE quantity = '__EXACT_DECIMAL_PENDING__'
),
colliding_rows AS MATERIALIZED (
  SELECT
    g.target_rowid AS group_id,
    u.quantity,
    CASE
      WHEN instr(u.quantity, '.') > 0 THEN substr(u.quantity, 1, instr(u.quantity, '.') - 1)
      ELSE u.quantity
    END AS int_part,
    CASE
      WHEN instr(u.quantity, '.') > 0 THEN substr(u.quantity, instr(u.quantity, '.') + 1)
      ELSE ''
    END AS frac_part
  FROM colliding_groups AS g
  CROSS JOIN usage AS u
  WHERE u.key_id = g.key_id
    AND u.model = g.model
    AND COALESCE(u.upstream, '') = g.upstream_key
    AND u.hour = g.hour
    AND u.pricing_selector = g.pricing_selector
    AND u.metric = g.metric
),
group_scale AS MATERIALIZED (
  SELECT
    group_id,
    MAX(length(int_part)) AS max_int,
    MAX(length(frac_part)) AS max_frac,
    (MAX(length(int_part)) + MAX(length(frac_part)) + 8) / 9 AS limb_count
  FROM colliding_rows
  GROUP BY group_id
),
scaled_rows AS (
  SELECT
    r.group_id,
    s.limb_count,
    s.max_frac,
    replace(printf('%*s', s.limb_count * 9 - length(r.int_part) - s.max_frac, ''), ' ', '0')
      || r.int_part
      || r.frac_part
      || replace(printf('%*s', s.max_frac - length(r.frac_part), ''), ' ', '0') AS padded_digits
  FROM colliding_rows AS r
  JOIN group_scale AS s ON s.group_id = r.group_id
),
limb_indices(group_id, limb_index, limb_count) AS (
  SELECT group_id, 0, limb_count
  FROM group_scale
  UNION ALL
  SELECT group_id, limb_index + 1, limb_count
  FROM limb_indices
  WHERE limb_index + 1 < limb_count
),
limb_sums AS MATERIALIZED (
  SELECT
    li.group_id,
    li.limb_index,
    SUM(
      CAST(
        substr(sr.padded_digits, (sr.limb_count - 1 - li.limb_index) * 9 + 1, 9)
        AS INTEGER
      )
    ) AS limb_sum
  FROM limb_indices AS li
  JOIN scaled_rows AS sr ON sr.group_id = li.group_id
  GROUP BY li.group_id, li.limb_index
),
carry_fold(group_id, limb_index, limb_count, carry, digits) AS (
  SELECT
    s.group_id,
    0,
    s.limb_count,
    ls.limb_sum / 1000000000,
    printf('%09d', ls.limb_sum % 1000000000)
  FROM group_scale AS s
  JOIN limb_sums AS ls ON ls.group_id = s.group_id AND ls.limb_index = 0
  UNION ALL
  SELECT
    cf.group_id,
    cf.limb_index + 1,
    cf.limb_count,
    (ls.limb_sum + cf.carry) / 1000000000,
    printf('%09d', (ls.limb_sum + cf.carry) % 1000000000) || cf.digits
  FROM carry_fold AS cf
  JOIN limb_sums AS ls ON ls.group_id = cf.group_id AND ls.limb_index = cf.limb_index + 1
  WHERE cf.limb_index + 1 < cf.limb_count
),
raw_totals AS (
  SELECT
    cf.group_id,
    s.max_frac,
    CASE WHEN cf.carry > 0 THEN CAST(cf.carry AS TEXT) || cf.digits ELSE cf.digits END AS full_digits
  FROM carry_fold AS cf
  JOIN group_scale AS s ON s.group_id = cf.group_id
  WHERE cf.limb_index = cf.limb_count - 1
),
formatted_totals AS (
  SELECT
    group_id,
    CASE
      WHEN max_frac = 0 THEN COALESCE(NULLIF(ltrim(full_digits, '0'), ''), '0')
      WHEN rtrim(substr(full_digits, length(full_digits) - max_frac + 1), '0') = ''
        THEN COALESCE(NULLIF(ltrim(substr(full_digits, 1, length(full_digits) - max_frac), '0'), ''), '0')
      ELSE
        COALESCE(NULLIF(ltrim(substr(full_digits, 1, length(full_digits) - max_frac), '0'), ''), '0')
        || '.'
        || rtrim(substr(full_digits, length(full_digits) - max_frac + 1), '0')
    END AS total_quantity
  FROM raw_totals
)
UPDATE usage_new
SET quantity = formatted_totals.total_quantity
FROM formatted_totals
WHERE usage_new.rowid = formatted_totals.group_id;

DROP INDEX _tmp_usage_new_exact_decimal;
DROP TABLE usage;
ALTER TABLE usage_new RENAME TO usage;
CREATE UNIQUE INDEX idx_usage_metric_identity
  ON usage (key_id, model, COALESCE(upstream, ''), hour, pricing_selector, metric);
CREATE INDEX idx_usage_metric_hour ON usage (hour);
CREATE INDEX idx_usage_metric_key_hour ON usage (key_id, hour);

CREATE TABLE usage_requests_new (
  key_id TEXT NOT NULL,
  model TEXT NOT NULL,
  upstream TEXT,
  hour TEXT NOT NULL,
  pricing_selector TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(pricing_selector) AND json_type(pricing_selector) = 'object'),
  requests INTEGER NOT NULL DEFAULT 0
);

INSERT INTO usage_requests_new (
  key_id, model, upstream, hour, pricing_selector, requests
)
SELECT
  key_id,
  model,
  NULLIF(COALESCE(upstream, ''), ''),
  hour,
  pricing_selector,
  SUM(requests)
FROM usage_requests
GROUP BY key_id, model, COALESCE(upstream, ''), hour, pricing_selector;

DROP TABLE usage_requests;
ALTER TABLE usage_requests_new RENAME TO usage_requests;
CREATE UNIQUE INDEX idx_usage_requests_identity
  ON usage_requests (key_id, model, COALESCE(upstream, ''), hour, pricing_selector);
CREATE INDEX idx_usage_requests_hour ON usage_requests (hour);
CREATE INDEX idx_usage_requests_key_hour ON usage_requests (key_id, hour);
