CREATE TABLE manager_squads (
  entry_id INTEGER NOT NULL,
  gw INTEGER NOT NULL,
  element_ids INTEGER[] NOT NULL,
  positions INTEGER[] NOT NULL,
  multipliers INTEGER[] NOT NULL,
  captains BOOLEAN[] NOT NULL,
  vice_captains BOOLEAN[] NOT NULL,
  fetched_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  pick_fetched_at TIMESTAMP(3)[] NOT NULL DEFAULT ARRAY[]::TIMESTAMP(3)[],
  CONSTRAINT manager_squads_pkey PRIMARY KEY (entry_id, gw),
  CONSTRAINT manager_squads_pick_arrays_check CHECK (
    cardinality(element_ids) > 0
    AND cardinality(element_ids) = cardinality(positions)
    AND cardinality(element_ids) = cardinality(multipliers)
    AND cardinality(element_ids) = cardinality(captains)
    AND cardinality(element_ids) = cardinality(vice_captains)
    AND cardinality(pick_fetched_at) IN (0, cardinality(element_ids))
  )
);

CREATE INDEX manager_squads_gw_entry_id_idx ON manager_squads (gw, entry_id);

CREATE VIEW manager_squad_picks AS
SELECT s.entry_id, s.gw, p.element_id, p.position, p.multiplier, p.is_captain, p.is_vice,
       COALESCE(p.fetched_at, s.fetched_at)::TIMESTAMP(3) AS fetched_at
FROM manager_squads s
CROSS JOIN LATERAL unnest(
  s.element_ids, s.positions, s.multipliers, s.captains, s.vice_captains, s.pick_fetched_at
) AS p(element_id, position, multiplier, is_captain, is_vice, fetched_at);
