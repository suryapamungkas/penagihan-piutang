import fs from "node:fs";
import path from "node:path";
import { loadPolicy } from "./config.ts";
import { AppDatabase, seedDemoData } from "./db.ts";
import { CollectionEngine } from "./agent.ts";
import { AgentTools } from "./tools.ts";

const dbPath = path.join(process.cwd(), "data", "penagihan.sqlite");
if (fs.existsSync(dbPath)) {
  fs.rmSync(dbPath, { force: true });
}
for (const suffix of ["-wal", "-shm"]) {
  if (fs.existsSync(dbPath + suffix)) fs.rmSync(dbPath + suffix, { force: true });
}

const policy = loadPolicy();
const db = new AppDatabase(dbPath);
const demoNow = new Date("2026-12-02T09:05:00+07:00");
seedDemoData(db, demoNow.toISOString());
const tools = new AgentTools(db, policy, { nowProvider: () => demoNow });
const engine = new CollectionEngine(db, policy, tools, { nowProvider: () => demoNow });
const cycle = engine.runDailyCycle();
console.log("Database demo berhasil dibuat & siklus harian dijalankan:", cycle);
db.close();
