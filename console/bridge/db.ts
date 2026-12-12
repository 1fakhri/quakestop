import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { DrillRecord, StoredEvent, ValidationRun } from "./types.ts";

export class Store {
  private db: Database.Database;
  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path);
    this.db.pragma("journal_mode = WAL");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, json TEXT NOT NULL, started_at REAL NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, settings_hash TEXT NOT NULL, json TEXT NOT NULL, started_at REAL NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS drills (id TEXT PRIMARY KEY, json TEXT NOT NULL, started_at REAL NOT NULL DEFAULT 0);
    `);
  }

  /** Upsert keyed by id (statusd resends its event ring on every reconnect). */
  upsertEvent(ev: StoredEvent): "inserted" | "updated" | "unchanged" {
    if (!ev || typeof ev.id !== "string" || ev.id.length === 0 || ev.id.length > 128) throw new Error("event.id must be a non-empty string");
    const json = JSON.stringify(ev);
    const row = this.db.prepare("SELECT json FROM events WHERE id = ?").get(ev.id) as { json: string } | undefined;
    if (row?.json === json) return "unchanged";
    const started = Number(ev.started_at);
    this.db
      .prepare("INSERT INTO events (id, json, started_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json, started_at = excluded.started_at")
      .run(ev.id, json, Number.isFinite(started) ? started : 0);
    return row ? "updated" : "inserted";
  }
  getEvent(id: string): StoredEvent | undefined {
    const r = this.db.prepare("SELECT json FROM events WHERE id = ?").get(id) as { json: string } | undefined;
    return r && JSON.parse(r.json);
  }
  /** How many events the store holds, and how many of them came from the dev fake target (`dev_fixture: true`). */
  countEvents(): { total: number; dev_fixture: number } {
    const r = this.db
      .prepare("SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN json_extract(json, '$.dev_fixture') = 1 THEN 1 ELSE 0 END), 0) AS dev FROM events")
      .get() as { total: number; dev: number };
    return { total: r.total, dev_fixture: r.dev };
  }
  /** Newest first; `offset` skips that many (Events: Show older pages through the store). */
  listEvents(limit = 200, offset = 0): StoredEvent[] {
    const rows = this.db.prepare("SELECT json FROM events ORDER BY started_at DESC, rowid DESC LIMIT ? OFFSET ?").all(limit, offset) as { json: string }[];
    return rows.map((r) => JSON.parse(r.json));
  }

  saveRun(run: ValidationRun): void {
    this.db
      .prepare("INSERT INTO runs (id, settings_hash, json, started_at) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET settings_hash = excluded.settings_hash, json = excluded.json")
      .run(run.id, run.settings_hash, JSON.stringify(run), run.started_at ?? 0);
  }
  getRun(id: string): ValidationRun | undefined {
    const r = this.db.prepare("SELECT json FROM runs WHERE id = ?").get(id) as { json: string } | undefined;
    return r && JSON.parse(r.json);
  }
  listRuns(limit = 100): ValidationRun[] {
    const rows = this.db.prepare("SELECT json FROM runs ORDER BY started_at DESC, rowid DESC LIMIT ?").all(limit) as { json: string }[];
    return rows.map((r) => JSON.parse(r.json));
  }
  /** Runs still "running" from a bridge that stopped mid-run can never finish: close them as errors. */
  abandonRunning(now = Date.now()): number {
    let n = 0;
    for (const r of this.db.prepare("SELECT json FROM runs").all() as { json: string }[]) {
      const run = JSON.parse(r.json) as ValidationRun;
      if (run.status !== "running") continue;
      run.status = "error";
      run.error = "bridge stopped during the run";
      run.finished_at = now;
      delete run.current;
      this.saveRun(run);
      n++;
    }
    return n;
  }
  runSettingsHash(id: string): string | undefined {
    return (this.db.prepare("SELECT settings_hash FROM runs WHERE id = ?").get(id) as { settings_hash: string } | undefined)?.settings_hash;
  }
  /** Drill results (bridge/drills.ts), upserted by id as the drill progresses. */
  saveDrill(d: DrillRecord): void {
    const t = d.started_at ?? d.ended_at ?? 0;
    this.db
      .prepare("INSERT INTO drills (id, json, started_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json, started_at = excluded.started_at")
      .run(d.id, JSON.stringify(d), t);
  }
  getDrill(id: string): DrillRecord | undefined {
    const r = this.db.prepare("SELECT json FROM drills WHERE id = ?").get(id) as { json: string } | undefined;
    return r && JSON.parse(r.json);
  }
  listDrills(limit = 100): DrillRecord[] {
    const rows = this.db.prepare("SELECT json FROM drills ORDER BY started_at DESC, rowid DESC LIMIT ?").all(limit) as { json: string }[];
    return rows.map((r) => JSON.parse(r.json));
  }
  /** Drills still "running" from a bridge that stopped can never see their end line: mark them lost. */
  abandonDrills(): number {
    let n = 0;
    for (const r of this.db.prepare("SELECT json FROM drills").all() as { json: string }[]) {
      const d = JSON.parse(r.json) as DrillRecord;
      if (d.status !== "running") continue;
      d.status = "lost";
      d.lost_reason = "the bridge stopped during the drill";
      this.saveDrill(d);
      n++;
    }
    return n;
  }
  close(): void {
    this.db.close();
  }
}
