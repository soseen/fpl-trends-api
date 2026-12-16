-- One frozen pre-deadline draw per week. Separate live and official picks
-- prevent projected lineups from being reused as checked observations.
CREATE TABLE analytics_eo_rosters (
  season varchar(10) NOT NULL,
  gw integer NOT NULL CHECK (gw BETWEEN 2 AND 38),
  deadline timestamptz NOT NULL,
  frozen_at timestamptz NOT NULL DEFAULT now(),
  draw jsonb NOT NULL,
  live jsonb,
  checked jsonb,
  revision uuid NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  phase text NOT NULL DEFAULT 'draw',
  retry_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (season, gw),
  CHECK (frozen_at < deadline)
);

-- Keep the earliest successful live trial, latest live and official replay.
CREATE TABLE analytics_eo_snapshots (
  season varchar(10) NOT NULL,
  gw integer NOT NULL,
  stage text NOT NULL CHECK (stage IN ('first', 'live', 'checked')),
  id uuid NOT NULL,
  benchmark_id uuid NOT NULL,
  roster_revision uuid NOT NULL,
  captured_at timestamptz NOT NULL DEFAULT now(),
  exposures jsonb NOT NULL,
  replay jsonb NOT NULL,
  PRIMARY KEY (season, gw, stage),
  FOREIGN KEY (season, gw) REFERENCES analytics_eo_rosters(season, gw) ON DELETE CASCADE
);
