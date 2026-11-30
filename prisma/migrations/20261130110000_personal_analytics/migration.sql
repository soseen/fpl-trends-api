ALTER TABLE analytics_jobs DROP CONSTRAINT analytics_jobs_kind_check;
ALTER TABLE analytics_jobs ADD CONSTRAINT analytics_jobs_kind_check
  CHECK (kind IN ('benchmark', 'manager', 'profile'));

CREATE TABLE analytics_manager_profiles (
  season VARCHAR(10) NOT NULL,
  entry_id INTEGER NOT NULL,
  payload JSONB NOT NULL,
  generated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (season, entry_id)
);
CREATE INDEX analytics_manager_profiles_generated_idx
  ON analytics_manager_profiles(generated_at DESC);
