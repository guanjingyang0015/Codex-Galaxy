import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { syncConversations, readLibrary, readLocalProjects, readThreadDetail } from "../sync.js";

test("sync groups rollout events by session_meta thread id", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "codex-galaxy-codex-"));
  const sessions = path.join(home, "sessions");
  await fs.mkdir(sessions, { recursive: true });
  const id = "019abcde-abcd-7abc-8abc-abcdefabcdef";
  await fs.writeFile(path.join(home, "session_index.jsonl"), JSON.stringify({ id, thread_name: "Galaxy project", updated_at: "2026-08-23T10:00:00Z" }) + "\n");
  await fs.writeFile(path.join(sessions, `rollout-2026-08-23T10-00-00-${id}.jsonl`), [
    JSON.stringify({ type: "session_meta", payload: { id, cwd: "C:\\work\\galaxy", model_provider: "openai" } }),
    JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "继续做切换器" }] }, timestamp: "2026-08-23T10:01:00Z" }),
    JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "开始实现" }] }, timestamp: "2026-08-23T10:02:00Z" }),
  ].join("\n") + "\n");
  const libraryFile = path.join(home, "library.json");
  const progress = [];
  const result = await syncConversations({ codexHome: home, libraryFile, accountId: "relay-b", onProgress: (entry) => progress.push(entry) });
  const library = await readLibrary(libraryFile);
  assert.equal(result.threads, 1);
  assert.equal(library.threads[0].id, id);
  assert.equal(library.threads[0].title, "Galaxy project");
  assert.equal(library.threads[0].messages.length, 2);
  assert.equal(library.threads[0].accounts[0], "relay-b");
  const detail = await readThreadDetail({ ...library.threads[0], messages: [], source: path.join(sessions, `rollout-2026-08-23T10-00-00-${id}.jsonl`) }, home);
  assert.equal(detail.messages[0].role, "user");
  assert.equal(detail.messages[1].role, "assistant");
  assert.deepEqual(progress[0], { phase: "scan", completed: 0, total: 2 });
  assert.deepEqual(progress.at(-1), { phase: "complete", completed: 2, total: 2 });
});

test("sync prefers the Codex threads SQLite catalog", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "codex-galaxy-sqlite-"));
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path.join(home, "state_5.sqlite"));
  db.exec("create table threads (id text primary key, title text, cwd text, model_provider text, rollout_path text, updated_at_ms integer)");
  db.prepare("insert into threads values (?, ?, ?, ?, ?, ?)").run("thread-sqlite", "SQLite project", "C:\\project", "openai", "sessions/rollout-thread-sqlite.jsonl", 1780000000000);
  db.close();
  await fs.writeFile(path.join(home, "session_index.jsonl"), `${JSON.stringify({ id: "thread-sqlite", thread_name: "Renamed in Codex", updated_at: "2026-08-24T08:00:00Z" })}\n`);
  await fs.mkdir(path.join(home, "sessions"), { recursive: true });
  await fs.writeFile(path.join(home, "sessions", "rollout-thread-sqlite.jsonl"), [
    JSON.stringify({ type: "session_meta", payload: { id: "thread-sqlite", cwd: "C:\\project", model_provider: "openai" } }),
    JSON.stringify({ type: "response_item", payload: { type: "reasoning", encrypted_content: "opaque-provider-data" } }),
  ].join("\n") + "\n");
  const libraryFile = path.join(home, "library.json");
  const result = await syncConversations({ codexHome: home, libraryFile, accountId: "official-a" });
  const library = await readLibrary(libraryFile);
  assert.equal(result.files, 1);
  assert.equal(library.threads[0].title, "Renamed in Codex");
  assert.equal(library.threads[0].provider, "openai");
  const detail = await readThreadDetail(library.threads[0], home);
  assert.equal(detail.compatibility.encryptedContent, true);
});

test("sync rebuilds the library from visible Codex rows and prunes archived, deleted, and internal threads", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "codex-galaxy-visible-sqlite-"));
  const sessions = path.join(home, "sessions");
  const archivedSessions = path.join(home, "archived_sessions");
  await fs.mkdir(sessions, { recursive: true });
  await fs.mkdir(archivedSessions, { recursive: true });
  await fs.writeFile(path.join(sessions, "active.jsonl"), `${JSON.stringify({ type: "session_meta", payload: { id: "active", model_provider: "openai" } })}\n`);
  await fs.writeFile(path.join(archivedSessions, "archived.jsonl"), `${JSON.stringify({ type: "session_meta", payload: { id: "archived", model_provider: "openai" } })}\n`);

  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path.join(home, "state_5.sqlite"));
  db.exec("create table threads (id text primary key, title text, cwd text, model_provider text, rollout_path text, updated_at_ms integer, archived integer, has_user_event integer, thread_source text)");
  const insert = db.prepare("insert into threads values (?, ?, ?, ?, ?, ?, ?, ?, ?)");
  insert.run("active", "Active project", "C:\\active", "openai", "sessions/active.jsonl", 1780000000000, 0, 1, "user");
  insert.run("archived", "Archived project", "C:\\old", "openai", "archived_sessions/archived.jsonl", 1770000000000, 1, 1, "user");
  insert.run("internal", "Internal agent", "C:\\active", "openai", "sessions/internal.jsonl", 1760000000000, 0, 1, "subagent");
  insert.run("empty", "Empty thread", "C:\\active", "openai", "sessions/empty.jsonl", 1750000000000, 0, 0, "user");
  db.close();

  await fs.writeFile(path.join(home, "session_index.jsonl"), [
    JSON.stringify({ id: "active", thread_name: "Renamed active project" }),
    JSON.stringify({ id: "archived", thread_name: "Renamed archived project" }),
    JSON.stringify({ id: "deleted", thread_name: "Deleted project" }),
  ].join("\n") + "\n");
  const libraryFile = path.join(home, "library.json");
  await fs.writeFile(libraryFile, `${JSON.stringify({
    version: 1,
    threads: [
      { id: "active", title: "Old active title", messages: [], accounts: ["official-a"] },
      { id: "archived", title: "Old archived title", messages: [], accounts: [] },
      { id: "deleted", title: "Old deleted title", messages: [], accounts: [] },
    ],
  })}\n`);

  const result = await syncConversations({ codexHome: home, libraryFile, accountId: "relay-b" });
  const library = await readLibrary(libraryFile);
  assert.equal(library.version, 2);
  assert.equal(result.threads, 1);
  assert.equal(result.removed, 2);
  assert.deepEqual(library.threads.map((thread) => thread.id), ["active"]);
  assert.equal(library.threads[0].title, "Renamed active project");
  assert.deepEqual(library.threads[0].accounts, ["official-a", "relay-b"]);
});

test("filesystem fallback reads active sessions only and never revives index-only archive rows", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "codex-galaxy-visible-files-"));
  const sessions = path.join(home, "sessions");
  const archivedSessions = path.join(home, "archived_sessions");
  await fs.mkdir(sessions, { recursive: true });
  await fs.mkdir(archivedSessions, { recursive: true });
  await fs.writeFile(path.join(sessions, "active.jsonl"), `${JSON.stringify({ type: "session_meta", payload: { id: "active", title: "Active", model_provider: "openai" } })}\n`);
  await fs.writeFile(path.join(archivedSessions, "archived.jsonl"), `${JSON.stringify({ type: "session_meta", payload: { id: "archived", title: "Archived", model_provider: "openai" } })}\n`);
  await fs.writeFile(path.join(home, "session_index.jsonl"), [
    JSON.stringify({ id: "active", thread_name: "Visible active" }),
    JSON.stringify({ id: "archived", thread_name: "Hidden archive" }),
    JSON.stringify({ id: "deleted", thread_name: "Hidden deleted" }),
  ].join("\n") + "\n");
  const libraryFile = path.join(home, "library.json");
  await fs.writeFile(libraryFile, `${JSON.stringify({ version: 1, threads: [
    { id: "archived", title: "Archived", messages: [], accounts: [] },
    { id: "deleted", title: "Deleted", messages: [], accounts: [] },
  ] })}\n`);

  const result = await syncConversations({ codexHome: home, libraryFile, accountId: "official-a" });
  const library = await readLibrary(libraryFile);
  assert.equal(result.files, 1);
  assert.equal(result.threads, 1);
  assert.equal(result.removed, 2);
  assert.deepEqual(library.threads.map((thread) => thread.id), ["active"]);
  assert.equal(library.threads[0].title, "Visible active");
});

test("sync merges the desktop local thread catalog so the current Codex project is not lost", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "codex-galaxy-local-catalog-"));
  const { DatabaseSync } = await import("node:sqlite");
  const root = new DatabaseSync(path.join(home, "state_5.sqlite"));
  root.exec("create table threads (id text primary key, title text, cwd text, model_provider text, rollout_path text, updated_at_ms integer, archived integer, has_user_event integer, thread_source text)");
  root.prepare("insert into threads values (?, ?, ?, ?, ?, ?, ?, ?, ?)").run("root", "Root", "C:\\root", "openai", null, 1780000000000, 0, 1, "user");
  root.close();
  await fs.mkdir(path.join(home, "sqlite"), { recursive: true });
  const desktop = new DatabaseSync(path.join(home, "sqlite", "codex-dev.db"));
  desktop.exec("create table local_thread_catalog (thread_id text primary key, display_title text, cwd text, model_provider text, source_updated_at real, source_kind text, missing_candidate integer)");
  desktop.prepare("insert into local_thread_catalog values (?, ?, ?, ?, ?, ?, ?)").run("desktop-only", "当前 Codex 项目", "C:\\codex账号同步", "openai", 1787627933, "vscode", 0);
  desktop.prepare("insert into local_thread_catalog values (?, ?, ?, ?, ?, ?, ?)").run("chatgpt-only", "不应进入项目列表", null, null, 1787627933, "chatgpt", 0);
  desktop.close();
  const history = new DatabaseSync(path.join(home, "thread_history_1.sqlite"));
  history.exec("create table thread_items (thread_id text, item_json text, item_type text, created_at_ms integer)");
  history.prepare("insert into thread_items values (?, ?, ?, ?)").run("desktop-only", JSON.stringify({ type: "userMessage", content: "current project" }), "userMessage", 1787627933000);
  history.close();
  const libraryFile = path.join(home, "library.json");
  const result = await syncConversations({ codexHome: home, libraryFile });
  const library = await readLibrary(libraryFile);
  assert.equal(result.threads, 2);
  assert.ok(library.threads.some((thread) => thread.id === "desktop-only" && thread.title === "当前 Codex 项目"));
  assert.equal(library.threads.some((thread) => thread.id === "chatgpt-only"), false);
});

test("sync includes desktop thread_history messages when no rollout path exists", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "codex-galaxy-thread-history-"));
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path.join(home, "thread_history_1.sqlite"));
  db.exec("create table thread_items (thread_id text, item_json text, item_type text, created_at_ms integer)");
  db.prepare("insert into thread_items values (?, ?, ?, ?)").run("desktop-thread", JSON.stringify({ type: "userMessage", content: [{ type: "text", text: "继续项目" }] }), "userMessage", 1787627933000);
  db.prepare("insert into thread_items values (?, ?, ?, ?)").run("desktop-thread", JSON.stringify({ type: "agentMessage", content: [{ type: "text", text: "开始处理" }] }), "agentMessage", 1787627934000);
  db.close();
  await fs.mkdir(path.join(home, "sqlite"), { recursive: true });
  const catalog = new DatabaseSync(path.join(home, "sqlite", "codex-dev.db"));
  catalog.exec("create table local_thread_catalog (thread_id text primary key, display_title text, cwd text, model_provider text, source_updated_at real, source_kind text, missing_candidate integer)");
  catalog.prepare("insert into local_thread_catalog values (?, ?, ?, ?, ?, ?, ?)").run("desktop-thread", "桌面项目", "C:\\project", "openai", 1787627934, "vscode", 0);
  catalog.close();
  const libraryFile = path.join(home, "library.json");
  await syncConversations({ codexHome: home, libraryFile });
  const library = await readLibrary(libraryFile);
  assert.deepEqual(library.threads[0].messages.map((message) => message.content), ["继续项目", "开始处理"]);
  const detail = await readThreadDetail(library.threads[0], home);
  assert.equal(detail.messages.length, 2);
});

test("thread detail returns the complete SQLite history instead of the list cache tail", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "codex-galaxy-thread-history-complete-"));
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path.join(home, "thread_history_1.sqlite"));
  db.exec("create table thread_items (thread_id text, item_json text, item_type text, created_at_ms integer)");
  for (let index = 0; index < 240; index += 1) {
    const type = index % 2 === 0 ? "userMessage" : "agentMessage";
    db.prepare("insert into thread_items values (?, ?, ?, ?)").run(
      "long-thread",
      JSON.stringify({ type, content: [{ type: "text", text: `message-${index}` }] }),
      type,
      1787627933000 + index,
    );
  }
  db.close();
  await fs.mkdir(path.join(home, "sqlite"), { recursive: true });
  const catalog = new DatabaseSync(path.join(home, "sqlite", "codex-dev.db"));
  catalog.exec("create table local_thread_catalog (thread_id text primary key, display_title text, cwd text, model_provider text, source_updated_at real, source_kind text, missing_candidate integer)");
  catalog.prepare("insert into local_thread_catalog values (?, ?, ?, ?, ?, ?, ?)").run("long-thread", "长对话", "C:\\project", "openai", 1787627934, "vscode", 0);
  catalog.close();

  const libraryFile = path.join(home, "library.json");
  await syncConversations({ codexHome: home, libraryFile });
  const library = await readLibrary(libraryFile);
  assert.equal(library.threads[0].messages.length, 200);
  const detail = await readThreadDetail(library.threads[0], home);
  assert.equal(detail.messages.length, 240);
  assert.equal(detail.messages[0].content, "message-0");
  assert.equal(detail.messages.at(-1).content, "message-239");
});

test("thread detail merges SQLite items that were not flushed to the rollout file", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "codex-galaxy-thread-history-merge-"));
  const sessions = path.join(home, "sessions");
  await fs.mkdir(sessions, { recursive: true });
  const rollout = path.join(sessions, "partial.jsonl");
  await fs.writeFile(rollout, [
    JSON.stringify({ type: "session_meta", payload: { id: "partial-thread", cwd: "C:\\project", model_provider: "openai" } }),
    JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "第一条" }] }, timestamp: "2026-09-01T10:00:00.000Z" }),
  ].join("\n") + "\n");

  const { DatabaseSync } = await import("node:sqlite");
  const history = new DatabaseSync(path.join(home, "thread_history_1.sqlite"));
  history.exec("create table thread_items (thread_id text, item_json text, item_type text, created_at_ms integer)");
  history.prepare("insert into thread_items values (?, ?, ?, ?)").run(
    "partial-thread",
    JSON.stringify({ type: "userMessage", content: [{ type: "text", text: "第一条" }] }),
    "userMessage",
    Date.parse("2026-09-01T10:00:00.000Z"),
  );
  history.prepare("insert into thread_items values (?, ?, ?, ?)").run(
    "partial-thread",
    JSON.stringify({ type: "agentMessage", content: [{ type: "text", text: "第二条仍在 SQLite" }] }),
    "agentMessage",
    Date.parse("2026-09-01T10:01:00.000Z"),
  );
  history.close();

  const detail = await readThreadDetail({ id: "partial-thread", source: rollout, cwd: "C:\\project", provider: "openai" }, home);
  assert.deepEqual(detail.messages.map((message) => message.content), ["第一条", "第二条仍在 SQLite"]);
});

test("sync accepts Windows extended rollout paths and keeps the source for full detail reads", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "codex-galaxy-extended-rollout-"));
  const sessions = path.join(home, "sessions");
  await fs.mkdir(sessions, { recursive: true });
  const rollout = path.join(sessions, "extended.jsonl");
  const threadId = "extended-thread";
  await fs.writeFile(rollout, [
    JSON.stringify({ type: "session_meta", payload: { id: threadId, cwd: "C:\\project", model_provider: "openai" } }),
    JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "完整原始回复" }] } }),
  ].join("\n") + "\n");

  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path.join(home, "state_5.sqlite"));
  db.exec("create table threads (id text primary key, title text, cwd text, model_provider text, rollout_path text, updated_at_ms integer)");
  const extended = process.platform === "win32" ? `\\\\?\\${rollout}` : rollout;
  db.prepare("insert into threads values (?, ?, ?, ?, ?, ?)").run(threadId, "扩展路径任务", "C:\\project", "openai", extended, 1780000000000);
  db.close();
  const libraryFile = path.join(home, "library.json");

  await syncConversations({ codexHome: home, libraryFile });
  const library = await readLibrary(libraryFile);
  assert.equal(library.threads[0].source, rollout);
  const detail = await readThreadDetail(library.threads[0], home);
  assert.equal(detail.messages[0].content, "完整原始回复");
});

test("modern root state is authoritative and legacy state cannot revive archived or stale projects", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "codex-galaxy-authoritative-root-"));
  const { DatabaseSync } = await import("node:sqlite");
  const root = new DatabaseSync(path.join(home, "state_5.sqlite"));
  root.exec("create table threads (id text primary key, title text, cwd text, model_provider text, rollout_path text, updated_at_ms integer, archived integer, has_user_event integer, thread_source text)");
  const insertRoot = root.prepare("insert into threads values (?, ?, ?, ?, ?, ?, ?, ?, ?)");
  insertRoot.run("active-root", "Active root", "C:\\active", "openai", null, 1780000000000, 0, 1, "user");
  insertRoot.run("archived-root", "Archived root", "C:\\old", "openai", null, 1770000000000, 1, 1, "user");
  root.close();

  await fs.mkdir(path.join(home, "sqlite"), { recursive: true });
  const legacy = new DatabaseSync(path.join(home, "sqlite", "state_5.sqlite"));
  legacy.exec("create table threads (id text primary key, title text, cwd text, model_provider text, rollout_path text, updated_at_ms integer, archived integer, has_user_event integer, thread_source text)");
  const insertLegacy = legacy.prepare("insert into threads values (?, ?, ?, ?, ?, ?, ?, ?, ?)");
  insertLegacy.run("archived-root", "Stale archive copy", "C:\\old", "openai", null, 1770000000000, 0, 1, "user");
  insertLegacy.run("legacy-only", "Stale legacy project", "C:\\old", "openai", null, 1760000000000, 0, 1, "user");
  legacy.close();

  const catalog = new DatabaseSync(path.join(home, "sqlite", "codex-dev.db"));
  catalog.exec("create table local_thread_catalog (thread_id text primary key, display_title text, cwd text, model_provider text, source_updated_at real, source_kind text, missing_candidate integer)");
  const insertCatalog = catalog.prepare("insert into local_thread_catalog values (?, ?, ?, ?, ?, ?, ?)");
  insertCatalog.run("desktop-current", "Current desktop chat", "C:\\current", "openai", 1787627934, "vscode", 0);
  insertCatalog.run("archived-root", "Archived desktop projection", "C:\\old", "openai", 1787627933, "vscode", 0);
  insertCatalog.run("catalog-without-history", "Stale catalog row", "C:\\old", "openai", 1787627932, "vscode", 0);
  catalog.close();

  const history = new DatabaseSync(path.join(home, "thread_history_1.sqlite"));
  history.exec("create table thread_items (thread_id text, item_json text, item_type text, created_at_ms integer)");
  history.prepare("insert into thread_items values (?, ?, ?, ?)").run("desktop-current", JSON.stringify({ type: "userMessage", content: "keep me" }), "userMessage", 1787627934000);
  history.prepare("insert into thread_items values (?, ?, ?, ?)").run("archived-root", JSON.stringify({ type: "userMessage", content: "do not revive" }), "userMessage", 1787627933000);
  history.close();

  const libraryFile = path.join(home, "library.json");
  const result = await syncConversations({ codexHome: home, libraryFile });
  const library = await readLibrary(libraryFile);
  assert.equal(result.threads, 2);
  assert.deepEqual(new Set(library.threads.map((thread) => thread.id)), new Set(["active-root", "desktop-current"]));
  assert.equal(library.threads.some((thread) => thread.id === "archived-root"), false);
  assert.equal(library.threads.some((thread) => thread.id === "legacy-only"), false);
  assert.equal(library.threads.some((thread) => thread.id === "catalog-without-history"), false);
});

test("sync keeps a real user thread when the root projection has_user_event is stale", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "codex-galaxy-stale-user-flag-"));
  const { DatabaseSync } = await import("node:sqlite");
  const root = new DatabaseSync(path.join(home, "state_5.sqlite"));
  root.exec("create table threads (id text primary key, title text, cwd text, model_provider text, rollout_path text, updated_at_ms integer, archived integer, has_user_event integer, thread_source text)");
  root.prepare("insert into threads values (?, ?, ?, ?, ?, ?, ?, ?, ?)").run("real-thread", "仍在使用的任务", "C:\\project", "galaxy", null, 1788250000000, 0, 0, "user");
  root.close();
  const history = new DatabaseSync(path.join(home, "thread_history_1.sqlite"));
  history.exec("create table thread_items (thread_id text, item_json text, item_type text, created_at_ms integer)");
  history.prepare("insert into thread_items values (?, ?, ?, ?)").run("real-thread", JSON.stringify({ type: "userMessage", content: "保留这条聊天" }), "userMessage", 1788250000000);
  history.close();
  const libraryFile = path.join(home, "library.json");

  const result = await syncConversations({ codexHome: home, libraryFile });
  const library = await readLibrary(libraryFile);
  assert.equal(result.threads, 1);
  assert.equal(library.threads[0].id, "real-thread");
  assert.equal(library.threads[0].messages[0].content, "保留这条聊天");
});

test("an empty transient scan preserves the existing local library", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "codex-galaxy-preserve-empty-scan-"));
  const libraryFile = path.join(home, "library.json");
  const original = {
    version: 2,
    catalogVersion: 5,
    syncedAt: "2026-09-01T00:00:00.000Z",
    threads: [{ id: "keep-thread", title: "不要丢失", messages: [{ role: "assistant", content: "GitHub 发布记录" }], accounts: ["api-a"] }],
  };
  await fs.writeFile(libraryFile, `${JSON.stringify(original)}\n`);
  await fs.writeFile(path.join(home, "session_index.jsonl"), `${JSON.stringify({ id: "keep-thread", thread_name: "索引仍在" })}\n`);

  const result = await syncConversations({ codexHome: home, libraryFile });
  const library = await readLibrary(libraryFile);
  assert.equal(result.preservedExisting, true);
  assert.equal(result.removed, 0);
  assert.equal(library.threads[0].id, "keep-thread");
  assert.equal(library.threads[0].messages[0].content, "GitHub 发布记录");
});

test("provider-scoped catalog gaps preserve local project records when requested", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "codex-galaxy-provider-gap-"));
  const projectDir = path.join(home, "workspace");
  await fs.mkdir(projectDir, { recursive: true });
  const libraryFile = path.join(home, "library.json");
  await fs.writeFile(libraryFile, `${JSON.stringify({
    version: 2,
    catalogVersion: 5,
    syncedAt: "2026-09-01T00:00:00.000Z",
    threads: [{ id: "official-hidden", title: "官方项目", cwd: projectDir, messages: [], accounts: ["official-a"] }],
  })}\n`);
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path.join(home, "state_5.sqlite"));
  db.exec("create table threads (id text primary key, title text, cwd text, model_provider text, rollout_path text, updated_at_ms integer, archived integer, has_user_event integer, thread_source text)");
  db.prepare("insert into threads values (?, ?, ?, ?, ?, ?, ?, ?, ?)").run("api-only", "API 项目", home, "relay-b", null, 1780000000000, 0, 1, "user");
  db.close();

  const result = await syncConversations({ codexHome: home, libraryFile, accountId: "api-b", preserveLocalProjects: true });
  const library = await readLibrary(libraryFile);
  assert.equal(result.threads, 2);
  assert.ok(library.threads.some((thread) => thread.id === "official-hidden"));
  assert.ok(library.threads.some((thread) => thread.id === "api-only"));
  assert.equal(result.removed, 0);
});

test("local project inventory is read from project roots independently of account renderer state", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "codex-galaxy-project-roots-"));
  const { DatabaseSync } = await import("node:sqlite");
  const database = new DatabaseSync(path.join(home, "state_5.sqlite"));
  database.exec("create table projects (id text primary key, name text, metadata text, position integer, created_at_ms integer, updated_at_ms integer)");
  database.exec("create table project_roots (project_id text, position integer, path text, primary key (project_id, position))");
  database.prepare("insert into projects values (?, ?, ?, ?, ?, ?)").run("project-b", "B 项目", "{}", 1, 1, 3);
  database.prepare("insert into projects values (?, ?, ?, ?, ?, ?)").run("project-a", "A 项目", "{}", 0, 1, 2);
  database.prepare("insert into project_roots values (?, ?, ?)").run("project-a", 1, "C:\\work\\a-secondary");
  database.prepare("insert into project_roots values (?, ?, ?)").run("project-a", 0, "C:\\work\\a");
  database.prepare("insert into project_roots values (?, ?, ?)").run("project-b", 0, "C:\\work\\b");
  database.close();

  const projects = await readLocalProjects(home);
  assert.deepEqual(projects, [
    { id: "project-a", name: "A 项目", roots: ["C:\\work\\a", "C:\\work\\a-secondary"] },
    { id: "project-b", name: "B 项目", roots: ["C:\\work\\b"] },
  ]);

  const verify = new DatabaseSync(path.join(home, "state_5.sqlite"), { readOnly: true });
  assert.equal(verify.prepare("select count(*) as count from projects").get().count, 2);
  verify.close();
});

test("local project registry links sessions by SQLite project_id even when cwd differs from the registered root", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "codex-galaxy-project-assignment-"));
  const sessions = path.join(home, "sessions");
  await fs.mkdir(sessions, { recursive: true });
  await fs.writeFile(path.join(sessions, "assigned.jsonl"), [
    JSON.stringify({ type: "session_meta", payload: { id: "assigned-thread", thread_name: "Mapped chat", cwd: "C:\\work\\repo\\subfolder", model_provider: "relay-b" } }),
    JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "mapped through project id" } }),
  ].join("\n") + "\n");
  const { DatabaseSync } = await import("node:sqlite");
  const database = new DatabaseSync(path.join(home, "state_5.sqlite"));
  database.exec("create table projects (id text primary key, name text, metadata text, position integer, created_at_ms integer, updated_at_ms integer)");
  database.exec("create table project_roots (project_id text, position integer, path text, primary key (project_id, position))");
  database.exec("create table threads (id text primary key, title text, cwd text, model_provider text, project_id text, rollout_path text, updated_at_ms integer, archived integer, has_user_event integer, thread_source text)");
  database.prepare("insert into projects values (?, ?, ?, ?, ?, ?)").run("project-id", "Repository", "{}", 0, 1, 3);
  database.prepare("insert into project_roots values (?, ?, ?)").run("project-id", 0, "C:\\work\\repo");
  database.prepare("insert into threads values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run("assigned-thread", "Mapped chat", "C:\\work\\repo\\subfolder", "relay-b", "project-id", "sessions/assigned.jsonl", 1780000000000, 0, 1, "user");
  database.close();

  const libraryFile = path.join(home, "library.json");
  const projectList = await readLocalProjects(home);
  await syncConversations({ codexHome: home, libraryFile, preserveLocalProjects: true });
  const library = await readLibrary(libraryFile);
  assert.equal(projectList[0].id, "project-id");
  assert.equal(library.threads[0].projectId, "project-id");
});

test("session files recover projects missing from a provider-scoped root catalog without reviving archived or subagent threads", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "codex-galaxy-session-fallback-"));
  const sessions = path.join(home, "sessions");
  await fs.mkdir(sessions, { recursive: true });
  const writeSession = (name, id, extra = {}) => fs.writeFile(path.join(sessions, name), [
    JSON.stringify({ type: "session_meta", payload: { id, thread_name: name, cwd: `C:\\work\\${id}`, model_provider: "openai", ...extra } }),
    JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: `session ${id}` } }),
  ].join("\n") + "\n");
  await writeSession("hidden-official.jsonl", "hidden-official");
  await writeSession("visible-api.jsonl", "visible-api", { model_provider: "relay-b" });
  await writeSession("archived.jsonl", "archived-session");
  await writeSession("subagent.jsonl", "subagent-session", { source: { subagent: "worker" } });

  const { DatabaseSync } = await import("node:sqlite");
  const root = new DatabaseSync(path.join(home, "state_5.sqlite"));
  root.exec("create table threads (id text primary key, title text, cwd text, model_provider text, project_id text, rollout_path text, updated_at_ms integer, archived integer, has_user_event integer, thread_source text)");
  const insert = root.prepare("insert into threads values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  insert.run("visible-api", "visible-api.jsonl", "C:\\work\\visible-api", "relay-b", null, "sessions/visible-api.jsonl", 1780000000000, 0, 1, "user");
  insert.run("archived-session", "archived.jsonl", "C:\\work\\archived-session", "openai", null, "sessions/archived.jsonl", 1770000000000, 1, 1, "user");
  root.close();

  const libraryFile = path.join(home, "library.json");
  const result = await syncConversations({ codexHome: home, libraryFile, accountId: "api-b", preserveLocalProjects: true });
  const library = await readLibrary(libraryFile);
  assert.equal(result.threads, 2);
  assert.deepEqual(new Set(library.threads.map((thread) => thread.id)), new Set(["visible-api", "hidden-official"]));
  assert.equal(library.threads.find((thread) => thread.id === "hidden-official").provider, "openai");
  assert.equal(library.threads.some((thread) => thread.id === "archived-session"), false);
  assert.equal(library.threads.some((thread) => thread.id === "subagent-session"), false);
});

test("sync filters non-chat thread_items, skips archived history, and keeps full readThreadDetail", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "codex-galaxy-history-filter-"));
  const { DatabaseSync } = await import("node:sqlite");
  const state = new DatabaseSync(path.join(home, "state_5.sqlite"));
  state.exec("create table threads (id text primary key, title text, cwd text, model_provider text, project_id text, rollout_path text, updated_at_ms integer, archived integer, has_user_event integer, thread_source text)");
  const insertThread = state.prepare("insert into threads values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  insertThread.run("active-thread", "Active chat", "C:\\work\\active", "galaxy", null, "", 1780000000000, 0, 1, "vscode");
  insertThread.run("archived-thread", "Archived chat", "C:\\work\\archived", "galaxy", null, "", 1770000000000, 1, 1, "vscode");
  state.close();

  const history = new DatabaseSync(path.join(home, "thread_history_1.sqlite"));
  history.exec("create table thread_items (thread_id text not null, turn_id text not null, item_id text not null, rollout_ordinal integer not null, created_at_ms integer not null, item_json text not null, item_type text not null default '')");
  history.exec("create index idx_thread_items_user_messages on thread_items(thread_id, rollout_ordinal) where item_type = 'userMessage'");
  const insertItem = history.prepare("insert into thread_items values (?, ?, ?, ?, ?, ?, ?)");
  for (let i = 0; i < 220; i += 1) {
    const type = i % 2 === 0 ? "userMessage" : "agentMessage";
    insertItem.run("active-thread", `turn-${i}`, `item-${i}`, i, 1780000000000 + i, JSON.stringify({ type, content: [{ type: "text", text: `msg-${i}` }] }), type);
  }
  insertItem.run("active-thread", "turn-heavy", "item-heavy-1", 998, 1780000999000, JSON.stringify({ type: "reasoning", content: [{ type: "text", text: "huge reasoning" }] }), "reasoning");
  insertItem.run("active-thread", "turn-heavy", "item-heavy-2", 999, 1780000999500, JSON.stringify({ type: "commandExecution", output: "huge command" }), "commandExecution");
  insertItem.run("archived-thread", "turn-arch", "item-arch-1", 1, 1770000000100, JSON.stringify({ type: "userMessage", content: "should stay skipped" }), "userMessage");
  history.close();

  const libraryFile = path.join(home, "library.json");
  const result = await syncConversations({ codexHome: home, libraryFile });
  const library = await readLibrary(libraryFile);
  assert.equal(result.threads, 1);
  assert.equal(library.threads[0].id, "active-thread");
  assert.equal(library.threads[0].messages.length, 200);
  assert.equal(library.threads[0].messages[0].content, "msg-20");
  assert.equal(library.threads[0].messages.at(-1).content, "msg-219");
  assert.equal(library.threads[0].messages.some((m) => m.content.includes("huge")), false);

  const detail = await readThreadDetail(library.threads[0], home);
  assert.equal(detail.messages.length, 220);
  assert.equal(detail.messages[0].content, "msg-0");
  assert.equal(detail.messages.at(-1).content, "msg-219");
});
