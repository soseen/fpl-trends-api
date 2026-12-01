CREATE TABLE analytics_comparison_snapshots (
  season VARCHAR(10) NOT NULL,
  gw INTEGER NOT NULL CHECK (gw BETWEEN 1 AND 38),
  id UUID NOT NULL,
  payload JSONB NOT NULL,
  finalized BOOLEAN NOT NULL DEFAULT false,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (season, gw)
);
