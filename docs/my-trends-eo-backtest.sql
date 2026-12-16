-- Research only. Run on a snapshot containing both matchday and finalized
-- publications. Only the last matchday state survives for each gameweek.
-- Change the season and GW window here to evaluate another set of weeks.
BEGIN READ ONLY;
SET LOCAL statement_timeout = '10s';
SET LOCAL lock_timeout = '1s';

WITH snapshots AS MATERIALIZED (
  SELECT m.gw, (m.payload->>'population')::float8 AS population,
         m.payload#>'{matchday,players}' AS players,
         m.payload->'exposures' AS small, b.payload->'exposures' AS large
  FROM analytics_matchday_benchmarks m
  JOIN analytics_publications p USING (season, gw)
  JOIN analytics_benchmarks b ON b.id = p.benchmark_id
  WHERE m.season = '2026-27' AND m.gw BETWEEN 12 AND 14
    AND m.data_checked AND p.finalized
    AND m.calculation_version = b.calculation_version
    AND jsonb_array_length(b.payload->'exposures') > 0
), small AS MATERIALIZED (
  SELECT s.gw, x.band, x.element, x.eo, x."effectiveSampleSize" AS n,
         x."captainRate" AS cap, x."tripleCaptainRate" AS tc
  FROM snapshots s
  CROSS JOIN LATERAL jsonb_to_recordset(s.small) AS x(
    band int, element int, eo float8, "effectiveSampleSize" float8,
    "captainRate" float8, "tripleCaptainRate" float8
  )
), large AS MATERIALIZED (
  SELECT s.gw, x.band, x.element, x.eo, x."effectiveSampleSize" AS n
  FROM snapshots s
  CROSS JOIN LATERAL jsonb_to_recordset(s.large) AS x(
    band int, element int, eo float8, "effectiveSampleSize" float8
  )
), support AS (
  -- Coverage belongs to the whole band. A missing player in an observed
  -- band contributes zero. A missing band supplies no information.
  SELECT gw, band, max(n) AS n FROM small WHERE band > 0 GROUP BY gw, band
), cells AS MATERIALIZED (
  SELECT s.gw, t.band, p.element, p.total_points AS pts,
         p.selected / s.population AS own, coalesce(f.eo, 0) AS reference,
         coalesce(t.n, 0) AS n, coalesce(l.eo, 0) AS direct,
         CASE WHEN t.n >= 10 AND l.element IS NOT NULL THEN l.cap
              WHEN g.n >= 50 THEN g.cap ELSE 0 END AS cap,
         CASE WHEN t.n >= 10 AND l.element IS NOT NULL THEN l.tc
              WHEN g.n >= 50 THEN g.tc ELSE 0 END AS tc
  FROM snapshots s
  CROSS JOIN LATERAL jsonb_to_recordset(s.players) AS p(
    element int, selected float8, total_points int
  )
  JOIN (
    SELECT f.gw, f.band, a.n FROM (
      SELECT gw, band FROM large WHERE band > 0 GROUP BY gw, band HAVING max(n) >= 50
    ) f LEFT JOIN support a USING (gw, band)
  ) t ON t.gw = s.gw
  LEFT JOIN small l ON l.gw = s.gw AND l.band = t.band AND l.element = p.element
  LEFT JOIN small g ON g.gw = s.gw AND g.band = 0 AND g.element = p.element
  LEFT JOIN large f ON f.gw = s.gw AND f.band = t.band AND f.element = p.element
), weights AS (
  SELECT targets.gw, targets.band, a.band AS source_band,
         a.n * exp(-0.5 * power(a.band - targets.band, 2)) AS w,
         sqrt(a.n) * exp(-0.5 * power((a.band - targets.band) / 1.5, 2)) AS wider_w
  FROM (SELECT DISTINCT gw, band FROM cells) targets
  JOIN support a ON a.gw = targets.gw AND abs(a.band - targets.band) <= 3
), pooled AS (
  SELECT c.gw, c.band, c.element,
         sum(w.w * coalesce(x.eo, 0)) / sum(w.w) AS estimate,
         sum(w.wider_w * coalesce(x.eo, 0)) / sum(w.wider_w) AS wider
  FROM cells c JOIN weights w USING (gw, band)
  LEFT JOIN small x ON x.gw = w.gw AND x.band = w.source_band AND x.element = c.element
  GROUP BY c.gw, c.band, c.element
  HAVING count(*) >= 2 AND min(abs(w.source_band - c.band)) <= 1 AND sum(w.w) >= 10
), inputs AS (
  SELECT c.*, greatest(own, cap + tc) + cap + 2 * tc AS fallback,
         least(1, greatest(0, (n - 25) / 25)) AS direct_share, p.estimate, p.wider
  FROM cells c LEFT JOIN pooled p USING (gw, band, element)
), errors AS (
  SELECT gw, band, pts, own, reference, n, method, value - reference AS gap
  FROM inputs
  CROSS JOIN LATERAL (VALUES
    ('current', CASE WHEN n >= 50 THEN direct ELSE fallback END),
    ('cutoff 10', CASE WHEN n >= 10 THEN direct ELSE fallback END),
    ('pool below 50', CASE WHEN n >= 50 THEN direct ELSE estimate END),
    ('taper', CASE WHEN n >= 50 THEN direct
                   ELSE direct_share * direct + (1 - direct_share) * estimate END),
    ('wider taper', CASE WHEN n >= 50 THEN direct
                         ELSE direct_share * direct + (1 - direct_share) * wider END)
  ) AS methods(method, value)
)
-- The candidate abstains when local support is inadequate. Count those
-- cases separately. Compare the same cells before drawing conclusions.
SELECT segment, method, count(*) AS cells, count(gap) AS evaluated,
       round((100 * avg(abs(gap)))::numeric, 2) AS mae_pp,
       round((100 * percentile_disc(0.95) WITHIN GROUP (ORDER BY abs(gap)))::numeric, 2) AS p95_pp,
       round((100 * avg(gap))::numeric, 2) AS bias_pp,
       round(avg(abs(pts * gap))::numeric, 3) AS excess_mae_pts
FROM errors
CROSS JOIN LATERAL (VALUES
  ('all', true), ('common', own >= 0.05), ('high EO', reference >= 0.10),
  ('common, haul', own >= 0.05 AND pts >= 10),
  ('common, empty', own >= 0.05 AND n = 0),
  ('common, thin', own >= 0.05 AND n < 50),
  ('common, dense', own >= 0.05 AND n >= 50),
  ('common, GW' || gw, own >= 0.05), ('common, band ' || band, own >= 0.05)
) AS segments(segment, included)
WHERE included
GROUP BY segment, method ORDER BY segment, method;
ROLLBACK;
