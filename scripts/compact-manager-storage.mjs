import "dotenv/config";
import { statfs } from "node:fs/promises";
import pg from "pg";

const command = process.argv[2];
if (
  ![
    "prepare",
    "sync",
    "cutover",
    "reclaim",
    "restore-squads",
    "verify",
  ].includes(command)
) {
  throw new Error(
    "Usage: node scripts/compact-manager-storage.mjs prepare|sync|cutover|reclaim|restore-squads|verify",
  );
}

const db = new pg.Client({
  connectionString: process.env.DATABASE_URL,
  application_name: "compact-manager-storage",
  options:
    "-c lock_timeout=1500 -c statement_timeout=90000 -c work_mem=24MB -c max_parallel_workers_per_gather=0",
});
const staging = "manager_storage_migration";
const minimumFree = 4n * 1024n ** 3n;
const width = 25_000;
const deltaSize = 1000;

const transaction = async (run, isolation = "") => {
  await db.query(`BEGIN ${isolation}`);
  try {
    const result = await run();
    await db.query("COMMIT");
    return result;
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  }
};

const checkSpace = async () => {
  const { bavail, bsize } = await statfs(process.cwd(), { bigint: true });
  if (bavail * bsize < minimumFree) {
    throw new Error(
      "Compaction paused to preserve 4 GiB of database disk headroom.",
    );
  }
};

const currentSeason = async () => {
  const {
    rows: [row],
  } = await db.query(
    "SELECT value FROM public.app_metadata WHERE key='current_season'",
  );
  if (!row?.value) throw new Error("Season is unavailable.");
  return row.value;
};

const state = async () => {
  const {
    rows: [row],
  } = await db.query(`SELECT season, phase FROM ${staging}.state`);
  if (!row || row.season !== (await currentSeason())) {
    throw new Error(
      "Compaction has no consistent state for the current season.",
    );
  }
  return row;
};

const initialize = async (season) =>
  transaction(async () => {
    await db.query(`
    CREATE SCHEMA IF NOT EXISTS ${staging};
    CREATE TABLE IF NOT EXISTS ${staging}.state (
      id boolean PRIMARY KEY DEFAULT true CHECK (id),
      season text NOT NULL,
      phase text NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ${staging}.dirty (entry_id integer PRIMARY KEY);
  `);
    const {
      rows: [previous],
    } = await db.query(`SELECT season, phase FROM ${staging}.state`);
    if (
      previous &&
      (previous.season !== season || previous.phase !== "copying")
    ) {
      throw new Error(
        "An existing compaction is ready, cut over, or was interrupted by a reset.",
      );
    }
    if (!previous) {
      const {
        rows: [{ occupied }],
      } = await db.query(
        "SELECT EXISTS(SELECT 1 FROM public.manager_squads) AS occupied",
      );
      if (occupied)
        throw new Error("Refusing to overwrite an active compact squad table.");
    }
    await db.query(
      `INSERT INTO ${staging}.state(season,phase) VALUES($1,'copying') ON CONFLICT(id) DO NOTHING`,
      [season],
    );
    await db.query(`
    CREATE TABLE IF NOT EXISTS ${staging}.analytics_manager_sources
      (LIKE public.analytics_manager_sources INCLUDING ALL);
    ALTER INDEX IF EXISTS ${staging}.analytics_manager_sources_fetched_at_idx
      RENAME TO analytics_manager_sources_fetched_idx;
    TRUNCATE public.manager_squads, ${staging}.analytics_manager_sources;
    CREATE OR REPLACE FUNCTION ${staging}.capture() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF TG_OP='TRUNCATE' THEN
        UPDATE ${staging}.state SET phase='invalid';
        RETURN NULL;
      END IF;
      IF TG_OP='DELETE' OR (TG_OP='UPDATE' AND NEW.entry_id<>OLD.entry_id) THEN
        INSERT INTO ${staging}.dirty VALUES(OLD.entry_id) ON CONFLICT(entry_id) DO UPDATE SET entry_id=excluded.entry_id;
      END IF;
      IF TG_OP IN ('INSERT', 'UPDATE') THEN
        INSERT INTO ${staging}.dirty VALUES(NEW.entry_id) ON CONFLICT(entry_id) DO UPDATE SET entry_id=excluded.entry_id;
      END IF;
      RETURN NULL;
    END
    $$;
    CREATE OR REPLACE TRIGGER capture_squad_changes
      AFTER INSERT OR UPDATE OR DELETE ON public.manager_pick_elements
      FOR EACH ROW EXECUTE FUNCTION ${staging}.capture();
    CREATE OR REPLACE TRIGGER capture_source_changes
      AFTER INSERT OR UPDATE OR DELETE ON public.analytics_manager_sources
      FOR EACH ROW EXECUTE FUNCTION ${staging}.capture();
    CREATE OR REPLACE TRIGGER capture_squad_reset
      AFTER TRUNCATE ON public.manager_pick_elements
      FOR EACH STATEMENT EXECUTE FUNCTION ${staging}.capture();
    CREATE OR REPLACE TRIGGER capture_source_reset
      AFTER TRUNCATE ON public.analytics_manager_sources
      FOR EACH STATEMENT EXECUTE FUNCTION ${staging}.capture();
  `);
  });

const bounds = async (table, suffix = "", params = []) => {
  const {
    rows: [{ low, high }],
  } = await db.query(
    `SELECT min(entry_id) AS low, max(entry_id) AS high FROM ${table} ${suffix}`,
    params,
  );
  return { low, high };
};

const visit = async ({ low, high }, processBatch) => {
  if (low === null) return;
  for (let first = low; first <= high; first += width) {
    await checkSpace();
    await processBatch(first, Math.min(high, first + width - 1));
  }
};

const fields =
  "entry_id, gw, element_id, position, multiplier, is_captain, is_vice, fetched_at";
const byRange = "entry_id BETWEEN $1 AND $2";
const byEntry = "entry_id=ANY($1::int[])";

const copySquads = async (filter, args) => {
  const { rowCount } = await db.query(
    `
    INSERT INTO public.manager_squads (
      entry_id,gw,element_ids,positions,multipliers,captains,vice_captains,fetched_at,pick_fetched_at
    )
    SELECT entry_id,gw,
      array_agg(element_id ORDER BY position,element_id),
      array_agg(position ORDER BY position,element_id),
      array_agg(multiplier ORDER BY position,element_id),
      array_agg(is_captain ORDER BY position,element_id),
      array_agg(is_vice ORDER BY position,element_id),
      max(fetched_at),
      CASE WHEN min(fetched_at)<>max(fetched_at)
        THEN array_agg(fetched_at ORDER BY position,element_id) ELSE ARRAY[]::timestamp(3)[] END
    FROM public.manager_pick_elements WHERE ${filter}
    GROUP BY entry_id,gw
  `,
    args,
  );

  // The actual serving view has to reproduce every source row, including a
  // partial lineup, an unusual multiplier, and legacy per-pick timestamps.
  const {
    rows: [result],
  } = await db.query(
    `
    WITH original AS MATERIALIZED (
      SELECT ${fields} FROM public.manager_pick_elements WHERE ${filter}
    ), unpacked AS MATERIALIZED (
      SELECT ${fields} FROM public.manager_squad_picks WHERE ${filter}
    )
    SELECT (SELECT count(*)::int FROM original) AS picks,
      (SELECT count(*)::int FROM unpacked) AS unpacked,
      NOT EXISTS(SELECT * FROM original EXCEPT ALL SELECT * FROM unpacked) AS exact
  `,
    args,
  );
  if (!result.exact || result.picks !== result.unpacked) {
    throw new Error("Compact squad data failed its exact round trip.");
  }
  return { squads: rowCount, picks: result.picks };
};

const sourceSeasons = async () => {
  const { rows } = await db.query(
    "SELECT DISTINCT season FROM public.analytics_manager_sources",
  );
  return rows.map(({ season }) => season);
};

const copySources = async (filter, args, current) => {
  const season = `$${args.length + 1}`;
  const {
    rows: [result],
  } = await db.query(
    `
    WITH projected AS MATERIALIZED (
      SELECT season,entry_id,kind,payload,finalized,fetched_at,
        CASE WHEN season=${season} AND jsonb_typeof(payload)='array'
          AND kind ~ '^picks:([1-9]|[12][0-9]|3[0-8])$'
          THEN payload = (
            SELECT jsonb_agg(jsonb_build_object(
              'element',p.element_id,'position',p.position,'multiplier',p.multiplier,
              'is_captain',p.is_captain,'is_vice_captain',p.is_vice
            ) ORDER BY p.position,p.element_id)
            FROM public.manager_squad_picks p
            WHERE p.entry_id=s.entry_id AND p.gw=substring(s.kind from 7)::int
          ) ELSE false END AS duplicate
      FROM public.analytics_manager_sources s WHERE ${filter}
    ), wrote AS (
      INSERT INTO ${staging}.analytics_manager_sources(season,entry_id,kind,payload,finalized,fetched_at)
      SELECT season,entry_id,kind,CASE WHEN duplicate THEN 'null'::jsonb ELSE payload END,finalized,fetched_at
      FROM projected
      RETURNING season
    )
    SELECT (SELECT count(*)::int FROM wrote) AS sources,
      count(*) FILTER(WHERE duplicate)::int AS duplicates
    FROM projected
  `,
    [...args, current],
  );
  return result;
};

const prepare = async () => {
  const season = await currentSeason();
  await checkSpace();
  await initialize(season);
  let squads = 0,
    picks = 0,
    sources = 0,
    duplicates = 0,
    batches = 0;
  await visit(
    await bounds("public.manager_pick_elements"),
    async (low, high) => {
      const result = await transaction(
        () => copySquads(byRange, [low, high]),
        "ISOLATION LEVEL REPEATABLE READ",
      );
      squads += result.squads;
      picks += result.picks;
      if (++batches % 25 === 0)
        console.info(
          JSON.stringify({
            event: "compact_squads_progress",
            batches,
            squads,
            picks,
          }),
        );
    },
  );
  for (const source of await sourceSeasons()) {
    await visit(
      await bounds("public.analytics_manager_sources", "WHERE season=$1", [
        source,
      ]),
      async (low, high) => {
        const result = await copySources(
          `${byRange} AND season=$3`,
          [low, high, source],
          season,
        );
        sources += result.sources;
        duplicates += result.duplicates;
        if (++batches % 25 === 0)
          console.info(
            JSON.stringify({
              event: "compact_sources_progress",
              batches,
              sources,
              duplicates,
            }),
          );
      },
    );
  }
  const update = await db.query(
    `UPDATE ${staging}.state SET phase='ready' WHERE season=$1 AND phase='copying'`,
    [await currentSeason()],
  );
  if (update.rowCount !== 1)
    throw new Error("Compaction state changed during preparation.");
  console.info(
    JSON.stringify({
      event: "compact_storage_prepared",
      squads,
      picks,
      sources,
      duplicates,
    }),
  );
};

const reconcile = async (season, seasons) => {
  const { rows } = await db.query(
    `
    DELETE FROM ${staging}.dirty
    WHERE entry_id IN (SELECT entry_id FROM ${staging}.dirty ORDER BY entry_id LIMIT $1)
    RETURNING entry_id
  `,
    [deltaSize],
  );
  if (!rows.length) return 0;
  const ids = rows.map((row) => row.entry_id);
  await db.query(`DELETE FROM public.manager_squads WHERE ${byEntry}`, [ids]);
  await copySquads(byEntry, [ids]);
  for (const source of seasons) {
    await db.query(
      `DELETE FROM ${staging}.analytics_manager_sources WHERE ${byEntry} AND season=$2`,
      [ids, source],
    );
    await copySources(`${byEntry} AND season=$2`, [ids, source], season);
  }
  return rows.length;
};

const sync = async () => {
  const { phase, season } = await state();
  if (phase !== "ready") throw new Error("Prepare compact storage first.");
  const seasons = await sourceSeasons();
  let total = 0;
  for (let batch = 0; batch < 50; batch++) {
    await checkSpace();
    let rows;
    try {
      rows = await transaction(
        () => reconcile(season, seasons),
        "ISOLATION LEVEL REPEATABLE READ",
      );
    } catch (error) {
      // A legacy writer refreshed the dirty entry after this snapshot.
      if (error.code !== "40001") throw error;
      continue;
    }
    total += rows;
    if (rows < deltaSize) break;
  }
  console.info(
    JSON.stringify({ event: "compact_storage_synced", managers: total }),
  );
};

const cutover = async () =>
  transaction(async () => {
    const { phase, season } = await state();
    if (phase !== "ready")
      throw new Error("Prepare compact storage before cutover.");
    // Drain the old worker and collector first. Queries served by HTTP use
    // published output and can continue through these locks.
    await db.query(
      "LOCK TABLE public.manager_pick_elements, public.analytics_manager_sources, public.manager_squads IN ACCESS EXCLUSIVE MODE NOWAIT",
    );
    const {
      rows: [{ pending }],
    } = await db.query(`SELECT count(*)::int AS pending FROM ${staging}.dirty`);
    if (pending > 5 * deltaSize)
      throw new Error("Run sync before cutover to bound the locked catch-up.");
    const seasons = await sourceSeasons();
    let changes = 0;
    for (let batch = 0; batch * deltaSize < pending; batch++) {
      changes += await reconcile(season, seasons);
    }
    if (changes !== pending)
      throw new Error("Dirty entries changed during cutover.");
    await db.query(`
    DROP TRIGGER capture_squad_changes ON public.manager_pick_elements;
    DROP TRIGGER capture_squad_reset ON public.manager_pick_elements;
    DROP TRIGGER capture_source_changes ON public.analytics_manager_sources;
    DROP TRIGGER capture_source_reset ON public.analytics_manager_sources;
    ALTER TABLE public.analytics_manager_sources RENAME TO legacy_sources;
    ALTER TABLE public.legacy_sources RENAME CONSTRAINT analytics_manager_sources_pkey TO legacy_sources_pkey;
    ALTER INDEX public.analytics_manager_sources_fetched_idx RENAME TO legacy_sources_fetched_idx;
    ALTER TABLE public.legacy_sources SET SCHEMA ${staging};
    ALTER TABLE ${staging}.analytics_manager_sources SET SCHEMA public;
    UPDATE ${staging}.state SET phase='cutover';
  `);
    console.info(JSON.stringify({ event: "compact_storage_cutover", changes }));
  });

const reclaim = async () =>
  transaction(async () => {
    const { phase } = await state();
    if (phase !== "cutover")
      throw new Error(
        "Cut over and verify the new release before reclaiming storage.",
      );
    await db.query(
      "LOCK TABLE public.manager_pick_elements IN ACCESS EXCLUSIVE MODE NOWAIT",
    );
    await db.query(`
    TRUNCATE public.manager_pick_elements;
    DROP TABLE ${staging}.legacy_sources, ${staging}.dirty, ${staging}.state;
    DROP FUNCTION ${staging}.capture();
    DROP SCHEMA ${staging};
  `);
    console.info(JSON.stringify({ event: "compact_storage_reclaimed" }));
  });

const verify = async () => {
  const {
    rows: [result],
  } = await db.query(
    "SELECT EXISTS(SELECT 1 FROM public.manager_pick_elements) AS legacy, to_regclass('manager_storage_migration.state') IS NOT NULL AS staged",
  );
  if (
    result.legacy &&
    (!result.staged || (await state()).phase !== "cutover")
  ) {
    throw new Error(
      "Run the compact manager storage cutover before starting this release.",
    );
  }
};
const restoreSquads = async () => {
  // The compact release stays available while a stopped writer's last committed
  // squads are expanded. Restart the old worker only after this completes.
  const original = await bounds("public.manager_squads");
  await checkSpace();
  await db.query("TRUNCATE public.manager_pick_elements");
  let picks = 0;
  await visit(original, async (first, last) => {
    const { rowCount } = await db.query(
      `
      INSERT INTO public.manager_pick_elements(${fields})
      SELECT ${fields} FROM public.manager_squad_picks WHERE ${byRange}
    `,
      [first, last],
    );
    picks += rowCount;
  });
  await db.query("ANALYZE public.manager_pick_elements");
  console.info(JSON.stringify({ event: "legacy_squads_restored", picks }));
};

await db.connect();
try {
  const {
    rows: [{ locked }],
  } = await db.query("SELECT pg_try_advisory_lock(871970202, 2) AS locked");
  if (!locked)
    throw new Error("Another compaction command is already running.");
  if (command === "prepare") await prepare();
  if (command === "sync") await sync();
  if (command === "cutover") await cutover();
  if (command === "reclaim") await reclaim();
  if (command === "restore-squads") await restoreSquads();
  if (command === "verify") await verify();
} finally {
  await db.end();
}
