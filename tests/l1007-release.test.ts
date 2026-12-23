import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,writeFile,rm,unlink} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {randomUUID} from "node:crypto";
import pg from "pg";
import {runMigrations,migrationManifest} from "../src/db/migrate.ts";
import type {Db} from "../src/db/pg.ts";

test("release manifest changes with SQL bytes and rejects duplicate migration sequence",async()=>{
 const dir=await mkdtemp(join(tmpdir(),"sw-manifest-"));
 try{
  const a=join(dir,"001_first.sql");await writeFile(a,"SELECT 1;\n");
  const before=migrationManifest(dir);assert.match(before.digest,/^[a-f0-9]{64}$/);
  await writeFile(a,"SELECT 2;\n");assert.notEqual(migrationManifest(dir).digest,before.digest);
  await writeFile(join(dir,"01_other.sql"),"SELECT 3;");assert.throws(()=>migrationManifest(dir),/Duplicate/);
 }finally{await rm(dir,{recursive:true,force:true});}
});

const url=process.env.SONICWAVE_INTEGRATION_DATABASE_URL;
test("real PostgreSQL migration ledger: legacy backfill, new migration atomicity, tamper/missing rejection and old-reader compatibility",{skip:!url,timeout:30000},async()=>{
 const dir=await mkdtemp(join(tmpdir(),"sw-ledger-"));const client=new pg.Client({connectionString:url!});
 await client.connect();const schema="sw_ledger_"+randomUUID().replaceAll("-","");
 const facade:Db={query:async(sql,args)=>client.query(sql,args as any[]) as any,ping:async()=>{},end:async()=>{}};
 // withTransaction() needs the pool-shaped hook createDb() exposes; hand it this single client.
 (facade as any).__pool={connect:async()=>({query:(sql:string,args?:unknown[])=>client.query(sql,args as any[]),release(){}})};
 const one=join(dir,"001_old.sql"),two=join(dir,"002_new.sql"),three=join(dir,"003_bad.sql");
 try{
  await client.query('CREATE SCHEMA '+schema);await client.query('SET search_path TO '+schema);
  await writeFile(one,"CREATE TABLE fixture (id INT PRIMARY KEY);");
  await client.query("CREATE TABLE schema_migrations(filename TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now());CREATE TABLE fixture(id INT PRIMARY KEY);INSERT INTO fixture VALUES (23);INSERT INTO schema_migrations(filename) VALUES ('001_old.sql')");
  await writeFile(two,"ALTER TABLE fixture ADD COLUMN note TEXT;");
  await runMigrations(facade,dir);await runMigrations(facade,dir);
  const rows=(await client.query("SELECT filename,checksum FROM schema_migrations ORDER BY filename")).rows;assert.deepEqual(rows,migrationManifest(dir).files.map(({filename,checksum})=>({filename,checksum})));
  assert.equal((await client.query("SELECT id FROM fixture")).rows[0].id,23);
  // Old reader's exact projection is unaffected by the additive checksum column.
  assert.deepEqual((await client.query("SELECT filename FROM schema_migrations ORDER BY filename")).rows,[{filename:"001_old.sql"},{filename:"002_new.sql"}]);
  await writeFile(one,"DROP TABLE fixture;");await assert.rejects(runMigrations(facade,dir),/checksum mismatch/);
  assert.equal((await client.query("SELECT id FROM fixture")).rows[0].id,23);
  await unlink(one);await assert.rejects(runMigrations(facade,dir),/absent from release/);
  await writeFile(one,"CREATE TABLE fixture (id INT PRIMARY KEY);");
  await writeFile(three,"CREATE TABLE should_rollback(id INT); SELECT missing_function();");await assert.rejects(runMigrations(facade,dir));
  assert.equal((await client.query("SELECT to_regclass('should_rollback') AS found")).rows[0].found,null);
  assert.equal((await client.query("SELECT count(*)::int AS n FROM schema_migrations")).rows[0].n,2);
 }finally{await client.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');await client.end();await rm(dir,{recursive:true,force:true});}
});
