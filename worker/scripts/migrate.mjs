#!/usr/bin/env node
// Database migrations. MongoDB has no schema, so a migration here is a
// script that adds fields or documents to existing data. Every migration only
// adds (never drops or overwrites data) and has a down() that removes exactly
// what its up() added, found by a marker field. Applied migrations are
// recorded in the "migrations" collection.
//
//   npm run migrate -- status                 which migrations have run
//   npm run migrate -- plan                   dry run: what the pending ones would do (no writes)
//   npm run migrate -- up                     run the pending ones
//   npm run migrate -- down <name>            undo the latest applied one
//
// Reads MONGODB_URI (and MONGODB_DB, default accounting_app) from the
// environment or the root .env. Writing to anything but a local database
// also needs --confirm-remote. Take a backup first (see CLAUDE.md).

import { MongoClient } from "mongodb";
import { ensureIndexes } from "../src/db.js";
import testFlags from "../migrations/001-test-flags.mjs";
import casesBackfill from "../migrations/002-cases-backfill.mjs";
import checklistTemplates from "../migrations/003-checklist-templates.mjs";

export const MIGRATIONS = [testFlags, casesBackfill, checklistTemplates];

const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]", "::1"];

export function isLocal(uri) {
  try {
    const url = new URL(uri);
    return url.protocol === "mongodb:" && LOCAL_HOSTS.includes(url.hostname);
  } catch {
    return false;
  }
}

function print(report) {
  console.log(JSON.stringify(report, null, 2));
}

async function main() {
  const [command = "status", name] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
  const confirmRemote = process.argv.includes("--confirm-remote");
  const uri = process.env.MONGODB_URI;
  const dbName = process.env.MONGODB_DB || "accounting_app";
  if (!uri) throw new Error("MONGODB_URI is not set (root .env or the environment).");
  const local = isLocal(uri);
  // Never print the connection string: it holds the password.
  console.log(`Database "${dbName}" on ${local ? "this computer" : "a remote server"}`);
  if (!local && (command === "up" || command === "down") && !confirmRemote) {
    throw new Error("This writes to a remote database. Back it up, run plan first, then add --confirm-remote.");
  }

  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 10000 });
  try {
    const db = client.db(dbName);
    const applied = new Map((await db.collection("migrations").find().toArray()).map((m) => [m._id, m]));
    const pending = MIGRATIONS.filter((m) => !applied.has(m.name));

    if (command === "status") {
      for (const m of MIGRATIONS) console.log(`${applied.has(m.name) ? "applied " + applied.get(m.name).appliedAt.toISOString() : "pending"}  ${m.name}: ${m.description}`);
    } else if (command === "plan") {
      if (!pending.length) console.log("Nothing pending.");
      for (const m of pending) {
        console.log(`\n== ${m.name} (dry run, nothing written) ==`);
        print(await m.plan(db));
      }
    } else if (command === "up") {
      if (!pending.length) console.log("Nothing pending.");
      else await ensureIndexes(db);
      for (const m of pending) {
        console.log(`\n== ${m.name} ==`);
        const report = await m.up(db);
        await db.collection("migrations").insertOne({ _id: m.name, appliedAt: new Date(), report });
        print(report);
      }
    } else if (command === "down") {
      const last = MIGRATIONS.filter((m) => applied.has(m.name)).pop();
      if (!last) throw new Error("No migration has been applied.");
      if (name !== last.name) throw new Error(`Undo the latest applied migration first: down ${last.name}`);
      console.log(`\n== undo ${last.name} ==`);
      print(await last.down(db));
      await db.collection("migrations").deleteOne({ _id: last.name });
    } else {
      throw new Error("Commands: status, plan, up, down <name>");
    }
  } finally {
    await client.close();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
