/**
 * Boot-time migration runner (2026-09). Runs every migrations/*.sql exactly
 * once, in filename order, tracked in schema_migrations. All files are
 * idempotent (CREATE ... IF NOT EXISTS), so a re-run is always safe.
 * Loud on failure: names the file and the Postgres error, never swallows.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { withTransaction, type Db } from "./pg.ts";
import { logger } from "../lib/logger.ts";

/** Migration files may carry a top-level BEGIN/COMMIT wrapper. The runner owns
 * the transaction, so strip the wrapper rather than let it commit early. */
export function migrationBody(sql: string): string {
  const begin = /^\s*(?:(?:--[^\n]*\n)\s*)*BEGIN\s*;/i;
  const end = /COMMIT\s*;\s*$/i;
  if (begin.test(sql) !== end.test(sql)) throw new Error("Unbalanced migration wrapper");
  return sql.replace(begin, "").replace(end, "");
}

const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

/** Ordered SHA-256 manifest of migration filename + exact SQL bytes. */
export function migrationManifest(dir = "migrations") {
  const names = readdirSync(dir).filter(f => /^\d+_[\w-]+\.sql$/.test(f)).sort();
  if (!names.length) throw new Error("No migration files found");
  const prefixes = new Set<string>();
  const files = names.map(filename => {
    const prefix = filename.split("_")[0]!.replace(/^0+(?=\d)/, "");
    if (prefixes.has(prefix)) throw new Error("Duplicate migration sequence: " + filename);
    prefixes.add(prefix);
    const bytes = readFileSync(join(dir, filename));
    return { filename, checksum: sha(bytes), sql: bytes.toString("utf8") };
  });
  const digest = sha(JSON.stringify(files.map(({ filename, checksum }) => ({ filename, checksum }))));
  return { files, digest };
}

/**
 * Runs every migrations/*.sql exactly once, in filename order, tracked in
 * schema_migrations with a SHA-256 of the SQL. One advisory lock and one
 * transaction: a failing file rolls the whole batch back. Every already-applied
 * file must still exist with the recorded checksum before any new DDL runs.
 * Legacy rows without a checksum are backfilled from the trusted release files
 * (a baseline, not proof of the bytes that originally executed). The checksum
 * column is nullable so the previous release can still read the ledger.
 */
export async function runMigrations(db: Db, dir = "migrations"): Promise<void> {
  const manifest = migrationManifest(dir);
  await withTransaction(db, async tx => {
    await tx.query("SET LOCAL lock_timeout = '15s'");
    await tx.query("SET LOCAL statement_timeout = '120s'");
    await tx.query("SELECT pg_advisory_xact_lock(8371201001)");
    await tx.query("CREATE TABLE IF NOT EXISTS schema_migrations (filename TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())");
    await tx.query("ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS checksum TEXT");
    const applied = new Map((await tx.query<{ filename: string; checksum: string | null }>("SELECT filename, checksum FROM schema_migrations")).rows.map(r => [r.filename, r.checksum]));
    const available = new Map(manifest.files.map(f => [f.filename, f]));
    for (const [filename, checksum] of applied) {
      const file = available.get(filename);
      if (!file) throw new Error("Applied migration absent from release: " + filename);
      if (checksum !== null && checksum !== file.checksum) throw new Error("Applied migration checksum mismatch: " + filename);
    }
    for (const { filename, checksum, sql } of manifest.files) {
      if (applied.has(filename)) {
        if (applied.get(filename) === null) {
          await tx.query("UPDATE schema_migrations SET checksum = $2 WHERE filename = $1 AND checksum IS NULL", [filename, checksum]);
          logger.info({ filename }, "Legacy migration checksum recorded from trusted release");
        }
        continue;
      }
      logger.info({ file: filename }, "migration: applying");
      try {
        await tx.query(migrationBody(sql));
        await tx.query("INSERT INTO schema_migrations (filename, checksum) VALUES ($1, $2)", [filename, checksum]);
      } catch (e: any) {
        logger.error({ file: filename, err: e?.message }, "migration: FAILED");
        throw e;
      }
      logger.info({ file: filename }, "migration: applied");
    }
  });
}

// ─── Standalone entry-point ───────────────────────────────────────────────────
// Run with: tsx src/db/migrate.ts
// Or via:   npm run migrate
// (The old guard compared import.meta.url with itself, so merely IMPORTING this
// module under tsx/ESM ran the CLI and exited. Compare with the entry script.)
if (typeof import.meta.url !== "undefined" && process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error("DATABASE_URL environment variable is not set");
    process.exit(1);
  }
  import("./pg.js").then(async ({ createDb }) => {
    const db = await createDb(url);
    try {
      await runMigrations(db);
      console.log("All migrations applied.");
    } finally {
      await db.end();
    }
  }).catch((err) => {
    console.error("Migration failed:", err);
    process.exit(1);
  });
}
