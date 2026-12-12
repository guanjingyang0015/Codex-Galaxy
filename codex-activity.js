import fs from "node:fs/promises";
import path from "node:path";

const TERMINAL_TURN_STATUSES = new Set([
  "completed",
  "failed",
  "cancelled",
  "canceled",
  "aborted",
  "interrupted",
  "error",
]);

// Codex can leave an `inProgress` row behind when the desktop process is
// crashed or force-terminated. A recent item/start timestamp is still
// treated as active, but an old marker must not block every future switch.
export const STALE_TURN_AFTER_MS = 30 * 60 * 1000;

function timestampMs(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  return numeric < 10_000_000_000 ? numeric * 1000 : numeric;
}

function isTerminalTurn(row) {
  const status = String(row?.status || "").trim().toLowerCase();
  return TERMINAL_TURN_STATUSES.has(status)
    || (row?.completed_at !== null && row?.completed_at !== undefined && String(row.completed_at).trim() !== "");
}

function laterTurnExists(row, turns) {
  if (!row?.thread_id) return false;
  const ordinal = Number(row.rollout_ordinal);
  const started = timestampMs(row.started_at);
  return turns.some((candidate) => {
    if (String(candidate.thread_id || "") !== String(row.thread_id)) return false;
    if (!isTerminalTurn(candidate)) return false;
    const candidateOrdinal = Number(candidate.rollout_ordinal);
    if (Number.isFinite(ordinal) && Number.isFinite(candidateOrdinal) && candidateOrdinal !== ordinal) {
      return candidateOrdinal > ordinal;
    }
    const candidateStarted = timestampMs(candidate.started_at);
    return started !== null && candidateStarted !== null && candidateStarted > started;
  });
}

function turnIsRecent(row, latestItemMs, now, staleAfterMs) {
  const started = timestampMs(row.started_at);
  const item = timestampMs(latestItemMs);
  const lastActivity = Math.max(started || 0, item || 0);
  if (!lastActivity) return true;
  return now - lastActivity <= staleAfterMs;
}

function unfinishedTurns(turns, latestItems, { now = Date.now(), staleAfterMs = STALE_TURN_AFTER_MS } = {}) {
  return turns.filter((row) => {
    if (isTerminalTurn(row)) return false;
    if (laterTurnExists(row, turns)) return false;
    return turnIsRecent(row, latestItems.get(String(row.thread_id || "")), now, staleAfterMs);
  });
}

function latestItemTimes(db, tables, threadIds = null) {
  const result = new Map();
  const targetIds = threadIds
    ? [...new Set([...threadIds].map((id) => String(id || "").trim()).filter(Boolean))]
    : null;
  if (targetIds && !targetIds.length) return result;
  for (const table of ["thread_items", "thread_realtime_items"]) {
    if (!tables.includes(table)) continue;
    const columns = db.prepare(`pragma table_info("${table}")`).all().map((row) => row.name);
    if (!columns.includes("thread_id") || !columns.includes("created_at_ms")) continue;
    if (targetIds) {
      const stmt = db.prepare(`select max(created_at_ms) as latest from "${table}" where thread_id = ?`);
      for (const key of targetIds) {
        const row = stmt.get(key);
        const latest = timestampMs(row?.latest);
        if (latest !== null) result.set(key, Math.max(result.get(key) || 0, latest));
      }
      continue;
    }
    for (const row of db.prepare(`select thread_id, max(created_at_ms) as latest from "${table}" group by thread_id`).all()) {
      const key = String(row.thread_id || "");
      if (!key) continue;
      const latest = timestampMs(row.latest);
      if (latest !== null) result.set(key, Math.max(result.get(key) || 0, latest));
    }
  }
  return result;
}

function readTurnRows(db, tables) {
  if (!tables.includes("thread_turns")) return null;
  const columns = db.prepare("pragma table_info(thread_turns)").all().map((row) => row.name);
  if (!columns.includes("status")) return null;
  const pick = (column) => columns.includes(column) ? `"${column}"` : "null";
  return db.prepare(`select ${pick("thread_id")} as thread_id, ${pick("rollout_ordinal")} as rollout_ordinal, "status" as status, ${pick("completed_at")} as completed_at, ${pick("started_at")} as started_at from thread_turns`).all();
}

export async function inspectCodexActivity(codexHome) {
  let DatabaseSync;
  try { ({ DatabaseSync } = await import("node:sqlite")); } catch { return { active: null, tasks: [] }; }
  const entries = await fs.readdir(codexHome, { withFileTypes: true }).catch(() => []);
  const databases = entries
    .filter((entry) => entry.isFile() && /^thread_history(?:_\d+)?\.sqlite$/i.test(entry.name))
    .map((entry) => path.join(codexHome, entry.name));
  let inspected = false;
  let uncertain = false;
  const tasks = new Map();
  for (const databasePath of databases) {
    let db;
    try { db = new DatabaseSync(databasePath, { readOnly: true }); } catch { uncertain = true; continue; }
    try {
      const tables = db.prepare("select name from sqlite_master where type='table'").all().map((row) => row.name);
      const rows = readTurnRows(db, tables);
      if (!rows) continue;
      inspected = true;
      const candidateThreadIds = new Set(
        rows
          .filter((row) => !isTerminalTurn(row) && !laterTurnExists(row, rows))
          .map((row) => String(row.thread_id || "").trim())
          .filter(Boolean),
      );
      const latestItems = latestItemTimes(db, tables, candidateThreadIds);
      const active = unfinishedTurns(rows, latestItems);
      for (const row of active) {
        const id = String(row.thread_id || "");
        const previous = tasks.get(id);
        const startedAt = timestampMs(row.started_at);
        const lastActivityAt = Math.max(startedAt || 0, latestItems.get(id) || 0) || null;
        if (!previous || (lastActivityAt || 0) > (previous.lastActivityAt || 0)) tasks.set(id, { id, title: id || "未知任务", cwd: "", source: "", status: String(row.status || "unknown"), startedAt, lastActivityAt });
      }
    } catch {
      uncertain = true;
    } finally {
      db.close();
    }
  }
  await enrichActiveTasks(codexHome, tasks, DatabaseSync);
  return { active: tasks.size ? true : inspected && !uncertain ? false : null, tasks: [...tasks.values()].sort((a, b) => (b.lastActivityAt || 0) - (a.lastActivityAt || 0)) };
}


// Metadata is descriptive only: unavailable titles must never hide an active turn.
async function enrichActiveTasks(codexHome, tasks, DatabaseSync) {
  if (!tasks.size) return;
  const entries = await fs.readdir(codexHome).catch(() => []);
  const nested = await fs.readdir(path.join(codexHome, "sqlite")).catch(() => []);
  const files = [...entries.filter(name => /^state(?:_\d+)?\.sqlite$/i.test(name)).map(name => path.join(codexHome, name)), ...nested.filter(name => /\.(sqlite|db)$/i.test(name)).map(name => path.join(codexHome, "sqlite", name))];
  for (const file of files) {
    let db;
    try {
      db = new DatabaseSync(file, { readOnly: true });
      const tables = db.prepare("select name from sqlite_master where type='table'").all().map(row => row.name);
      if (tables.includes("threads")) {
        const columns = db.prepare("pragma table_info(threads)").all().map(row => row.name);
        if (columns.includes("id")) for (const task of tasks.values()) {
          const pick = column => columns.includes(column) ? '"' + column + '"' : "null";
          const row = db.prepare('select ' + ["title", "cwd", "thread_source", "source"].map(c => pick(c) + ' as "' + c + '"').join(', ') + ' from threads where id = ?').get(task.id);
          if (row) Object.assign(task, { title: row.title || task.title, cwd: row.cwd || task.cwd, source: row.thread_source || row.source || task.source });
        }
      }
      if (tables.includes("automation_runs")) {
        const columns = db.prepare("pragma table_info(automation_runs)").all().map(row => row.name);
        if (columns.includes("thread_id")) for (const task of tasks.values()) {
          const pick = column => columns.includes(column) ? '"' + column + '"' : "null";
          const row = db.prepare('select ' + ["thread_title", "source_cwd"].map(c => pick(c) + ' as "' + c + '"').join(', ') + ' from automation_runs where thread_id = ? limit 1').get(task.id);
          if (row) {
            task.source = "automation";
            if (task.title === task.id && row.thread_title) task.title = row.thread_title;
            if (!task.cwd && row.source_cwd) task.cwd = row.source_cwd;
          }
        }
      }
    } catch { /* Keep the active task and its ID when metadata cannot be read. */ }
    finally { db?.close(); }
  }
}

export async function hasActiveCodexTurn(codexHome) {
  return (await inspectCodexActivity(codexHome)).active;
}

export async function latestCodexThreadId(codexHome) {
  let DatabaseSync;
  try { ({ DatabaseSync } = await import("node:sqlite")); } catch { return null; }
  const databasePath = path.join(codexHome, "state_5.sqlite");
  let db;
  try { db = new DatabaseSync(databasePath, { readOnly: true }); } catch { return null; }
  try {
    const tables = db.prepare("select name from sqlite_master where type='table'").all().map((row) => row.name);
    if (!tables.includes("threads")) return null;
    const columns = db.prepare("pragma table_info(threads)").all().map((row) => row.name);
    if (!columns.includes("id")) return null;
    const source = columns.includes("thread_source") ? "lower(coalesce(thread_source, '')) not in ('automation', 'subagent', 'sub_agent', 'internal', 'guardian_review')" : "1 = 1";
    const archived = columns.includes("archived") ? "coalesce(archived, 0) = 0" : "1 = 1";
    if (tables.includes("thread_turns")) {
      const turnRows = readTurnRows(db, tables);
      if (turnRows) {
        const active = unfinishedTurns(turnRows, new Map())
          .sort((left, right) => (timestampMs(right.started_at) || 0) - (timestampMs(left.started_at) || 0))[0];
        if (active?.thread_id) return String(active.thread_id);
      }
    }
    const updated = columns.includes("updated_at_ms") ? `"updated_at_ms"` : columns.includes("updated_at") ? `"updated_at"` : "rowid";
    const row = db.prepare(`select id from threads where ${archived} and ${source} order by ${updated} desc limit 1`).get();
    return row?.id ? String(row.id) : null;
  } catch {
    return null;
  } finally {
    db.close();
  }
}
