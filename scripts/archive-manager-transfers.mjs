import "dotenv/config";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  rename,
  statfs,
  unlink,
  writeFile,
} from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import pg from "pg";

const [directory, mode] = process.argv.slice(2);
if (
  !directory ||
  !isAbsolute(directory) ||
  (mode !== undefined && mode !== "--retire")
) {
  throw new Error(
    "Usage: node scripts/archive-manager-transfers.mjs /private/archive-directory [--retire]",
  );
}
const databaseUrl = new URL(process.env.DATABASE_URL);
if (!["localhost", "127.0.0.1", "[::1]"].includes(databaseUrl.hostname)) {
  throw new Error(
    "Run this archive on the database host with a loopback connection.",
  );
}
process.umask(0o077);
await mkdir(directory, { recursive: true, mode: 0o700 });
const target = await lstat(directory);
if (
  !target.isDirectory() ||
  (target.mode & 0o077) !== 0 ||
  target.uid !== process.getuid()
) {
  throw new Error(
    "The archive directory must be private and owned by the operator.",
  );
}

const db = new pg.Client({
  connectionString: databaseUrl.href,
  application_name: "archive-manager-transfers",
  options: "-c lock_timeout=1500 -c statement_timeout=180000",
});
const env = {
  ...process.env,
  PGHOST: databaseUrl.hostname.replace(/^\[|\]$/g, ""),
  PGPORT: databaseUrl.port || "5432",
  PGDATABASE: decodeURIComponent(databaseUrl.pathname.slice(1)),
  PGUSER: decodeURIComponent(databaseUrl.username),
  PGPASSWORD: decodeURIComponent(databaseUrl.password),
  PGOPTIONS: "-c lock_timeout=1500 -c statement_timeout=180000",
};
const retire = mode === "--retire";
const stamp = new Date().toISOString().replaceAll(/[-:.]/g, "");
const file = join(directory, `manager-transfers-${stamp}.dump`);
const partial = `${file}.partial`;
const doc = `${file}.json`;
const minimumFree = 4n * 1024n ** 3n;

const checkSpace = async () => {
  const { bavail, bsize } = await statfs(directory, { bigint: true });
  if (bavail * bsize < minimumFree) {
    throw new Error(
      "Archive paused to preserve 4 GiB of database disk headroom.",
    );
  }
};

const run = (binary, args, stdout = "ignore") => {
  const child = spawn(binary, args, {
    env,
    stdio: ["ignore", stdout, "inherit"],
  });
  const done = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${binary} exited with status ${code}`));
    });
  });
  return { child, done };
};

const verifyArchive = async (rows) => {
  const { child, done } = run(
    "pg_restore",
    ["--data-only", "--file=-", partial],
    "pipe",
  );
  let copy = false;
  let completed = false;
  let count = 0;
  let malformed = false;
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  await Promise.all([
    done,
    (async () => {
      for await (const line of lines) {
        if (copy && line === "\\.") {
          completed = true;
          copy = false;
        } else if (copy) {
          count += 1;
          if (
            !/^(?:-?\d+\t){6}\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d+)?$/.test(
              line,
            )
          ) {
            malformed = true;
          }
        } else if (line.startsWith("COPY public.manager_transfers (")) {
          copy = true;
        }
      }
    })(),
  ]);
  if (!completed || malformed || count !== rows) {
    throw new Error(
      `Transfer archive failed its complete readback (${count}/${rows} rows).`,
    );
  }
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(partial)) hash.update(chunk);
  return hash.digest("hex");
};

const removeGuard = `
  DROP TRIGGER IF EXISTS manager_transfers_archive_guard ON public.manager_transfers;
  DROP FUNCTION IF EXISTS public.manager_transfers_archive_guard();
`;

let guarded = false;
await db.connect();
try {
  const {
    rows: [{ locked }],
  } = await db.query("SELECT pg_try_advisory_lock(871970202, 3) AS locked");
  if (!locked) throw new Error("Another transfer archive is already running.");
  await checkSpace();
  if (retire) {
    // Writers already use validated snapshots. Allow routine deletes during
    // the dump and refuse any new or modified legacy facts until retire.
    await db.query(`
      CREATE OR REPLACE FUNCTION public.manager_transfers_archive_guard()
        RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          RAISE EXCEPTION 'Legacy transfers are being archived';
        END
        $$;
      CREATE OR REPLACE TRIGGER manager_transfers_archive_guard
        BEFORE INSERT OR UPDATE OR TRUNCATE ON public.manager_transfers
        FOR EACH STATEMENT EXECUTE FUNCTION public.manager_transfers_archive_guard();
    `);
    guarded = true;
  }
  await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  await db.query("SET LOCAL idle_in_transaction_session_timeout = '10min'");
  const {
    rows: [source],
  } = await db.query(`
    SELECT pg_export_snapshot() AS snapshot,
      (SELECT value FROM public.app_metadata WHERE key='current_season') AS season,
      (SELECT count(*)::int FROM public.manager_transfers) AS rows
  `);
  if (!source.season || source.rows < 1)
    throw new Error("No season transfer rows are available to archive.");

  const dump = run("pg_dump", [
    "--format=custom",
    "--compress=zstd:3",
    "--data-only",
    "--no-owner",
    "--no-privileges",
    "--table=public.manager_transfers",
    `--snapshot=${source.snapshot}`,
    `--file=${partial}`,
  ]);
  let spaceError;
  const monitor = setInterval(() => {
    void checkSpace().catch((error) => {
      spaceError = error;
      dump.child.kill();
    });
  }, 2000);
  try {
    await dump.done.catch((error) => {
      throw spaceError ?? error;
    });
  } finally {
    clearInterval(monitor);
  }
  await db.query("COMMIT");
  const sha256 = await verifyArchive(source.rows);
  const archive = await open(partial, "r");
  try {
    await archive.sync();
  } finally {
    await archive.close();
  }
  await rename(partial, file);
  await writeFile(
    doc,
    `${JSON.stringify({ season: source.season, rows: source.rows, sha256 })}\n`,
    { flag: "wx", flush: true },
  );
  const archiveDirectory = await open(directory, "r");
  try {
    await archiveDirectory.sync();
  } finally {
    await archiveDirectory.close();
  }
  console.info(
    JSON.stringify({
      event: "legacy_transfers_archived",
      file,
      rows: source.rows,
      sha256,
    }),
  );

  if (retire) {
    await db.query("BEGIN");
    await db.query(
      "LOCK TABLE public.manager_transfers IN ACCESS EXCLUSIVE MODE",
    );
    const {
      rows: [current],
    } = await db.query(
      "SELECT value FROM public.app_metadata WHERE key='current_season'",
    );
    if (current?.value !== source.season)
      throw new Error("Season changed during archive.");
    await db.query(removeGuard);
    await db.query("TRUNCATE public.manager_transfers");
    await db.query("COMMIT");
    guarded = false;
    console.info(JSON.stringify({ event: "legacy_transfers_retired", file }));
  }
} finally {
  try {
    await db.query("ROLLBACK");
    if (guarded) await db.query(removeGuard);
  } finally {
    await db.end();
    await unlink(partial).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}
