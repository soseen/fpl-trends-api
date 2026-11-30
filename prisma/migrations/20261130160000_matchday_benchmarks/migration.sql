ALTER TABLE analytics_publications ADD COLUMN finalized BOOLEAN NOT NULL DEFAULT false;
UPDATE analytics_publications p
SET finalized = COALESCE((b.payload->>'finalized')::boolean, false)
FROM analytics_benchmarks b
WHERE b.id = p.benchmark_id;

CREATE TABLE analytics_matchday_benchmarks (
  season VARCHAR(10) NOT NULL,
  gw INTEGER NOT NULL CHECK (gw BETWEEN 1 AND 38),
  id UUID NOT NULL,
  calculation_version INTEGER NOT NULL,
  data_checked BOOLEAN NOT NULL,
  feed_hash TEXT NOT NULL,
  payload JSONB NOT NULL,
  roster JSONB,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (season, gw)
);

-- The workloads publish independently. The official full draw always wins
-- after finalization, even if it publishes while a matchday refresh is active.
CREATE VIEW analytics_serving_benchmarks AS
SELECT b.id, p.season, p.gw, b.calculation_version, b.payload
FROM analytics_publications p
JOIN analytics_benchmarks b ON b.id = p.benchmark_id
LEFT JOIN analytics_matchday_benchmarks m
  ON m.season = p.season AND m.gw = p.gw AND m.calculation_version = b.calculation_version
WHERE m.id IS NULL OR p.finalized
UNION ALL
SELECT m.id, m.season, m.gw, m.calculation_version, m.payload
FROM analytics_matchday_benchmarks m
WHERE NOT EXISTS (
  SELECT 1
  FROM analytics_publications p
  JOIN analytics_benchmarks b ON b.id = p.benchmark_id
  WHERE p.season = m.season AND p.gw = m.gw
    AND b.calculation_version = m.calculation_version
    AND p.finalized
);
