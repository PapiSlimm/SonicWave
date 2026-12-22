import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * Regression guard for the P0 "missing users table": every table the application
 * SQL touches must be created by a migration. Catches the next missing table in
 * CI instead of at the first production register/login.
 */
function walk(dir: string, out: string[] = []): string[] {
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith(".ts")) out.push(p);
  }
  return out;
}

const migrations = readdirSync("migrations").filter((f) => f.endsWith(".sql")).sort()
  .map((f) => readFileSync(join("migrations", f), "utf8")).join("\n");

const created = new Set(
  [...migrations.matchAll(/CREATE TABLE(?: IF NOT EXISTS)?\s+([a-z_]+)/gi)].map((m) => m[1]!.toLowerCase()),
);
created.add("schema_migrations"); // created by the runner itself

test("migrations create the core tables", () => {
  for (const t of ["users", "projects", "project_states", "entitlements", "processed_webhooks",
    "generated_tracks", "ai_generation_usage", "waitlist"]) {
    assert.ok(created.has(t), `no migration creates table "${t}"`);
  }
});

test("every table referenced by application SQL exists in a migration", () => {
  const used = new Map<string, string>();
  for (const file of walk("src")) {
    const src = readFileSync(file, "utf8");
    // Only look inside string/template literals that read like SQL.
    for (const lit of src.matchAll(/(["'`])((?:\\.|(?!\1)[^\\])*?)\1/gs)) {
      const text = lit[2]!;
      if (!/\b(SELECT|INSERT|UPDATE|DELETE)\b/.test(text)) continue;
      for (const m of text.matchAll(/\b(?:FROM|INTO|UPDATE|JOIN)\s+([a-z_]+)/g)) {
        const t = m[1]!.toLowerCase();
        if (["set", "select", "now", "lateral", "only"].includes(t)) continue;
        used.set(t, file);
      }
    }
  }
  const missing = [...used].filter(([t]) => !created.has(t) && t !== "information_schema");
  assert.deepEqual(missing, [], `tables used but never created: ${missing.map(([t, f]) => `${t} (${f})`).join(", ")}`);
});

test("render.yaml supplies JWT_SECRET (config fails closed without it)", () => {
  const y = readFileSync("render.yaml", "utf8");
  assert.match(y, /key:\s*JWT_SECRET\s*\n\s*generateValue:\s*true/);
});

test("no Firebase in source or dependencies", () => {
  const pkg = readFileSync("package.json", "utf8");
  assert.ok(!/firebase/i.test(pkg));
  for (const file of walk("src")) {
    const code = readFileSync(file, "utf8").split("\n").filter((l) => /^\s*import\b/.test(l)).join("\n");
    assert.ok(!/firebase/i.test(code), `${file} imports firebase`);
  }
});
