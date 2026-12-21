import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

/** Run Zotero-shaped SQL against a real in-memory SQLite connection. */
function database() {
  const sqlite = new DatabaseSync(":memory:");
  const db = {
    async queryAsync(sql: string, params: unknown[] = []) {
      const statement = sqlite.prepare(sql);
      const values = Array.isArray(params) ? params : [params];
      return statement.columns().length
        ? statement.all(...(values as never[]))
        : statement.run(...(values as never[]));
    },
    async executeTransaction<T>(work: () => Promise<T>): Promise<T> {
      sqlite.exec("BEGIN");
      try {
        const result = await work();
        sqlite.exec("COMMIT");
        return result;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  };
  return { sqlite, db };
}

/** Add a private paper conversation and its registry identity. */
function addConversation(
  sqlite: DatabaseSync,
  key: number,
  paper: number,
  profile: string,
  target = 0,
) {
  sqlite
    .prepare(
      `INSERT INTO llm_for_zotero_paper_conversations
       (conversation_key,library_id,paper_item_id,webchat_session)
       VALUES (?,?,?,0)`,
    )
    .run(key, 1, paper);
  sqlite
    .prepare(
      `INSERT INTO llm_for_zotero_conversation_registry
       (instance_id,conversation_id,legacy_conversation_key,system,kind,
        profile_signature,library_id,paper_item_id,created_at,updated_at,
        valid,is_paper_restore_target)
       VALUES (?,?,?,?,?,?,?,?,1,1,1,?)`,
    )
    .run(
      `instance-${key}`,
      `conversation-${key}`,
      key,
      "upstream",
      "paper",
      profile,
      1,
      paper,
      target,
    );
}

test("Lite restore imports a valid state choice and leaves Zotero's database private-table free", async () => {
  const host = database();
  const plugin = database();
  const prefs = new Map<string, string>();
  host.sqlite.exec(
    "CREATE TABLE items(itemID INTEGER PRIMARY KEY,libraryID INTEGER); CREATE TABLE deletedItems(itemID INTEGER PRIMARY KEY); INSERT INTO items VALUES (10,1),(11,1),(12,1);",
  );
  plugin.sqlite.exec(`
    CREATE TABLE llm_for_zotero_conversation_registry(
      instance_id TEXT,conversation_id TEXT PRIMARY KEY,legacy_conversation_key INTEGER,
      system TEXT,kind TEXT,profile_signature TEXT,library_id INTEGER,
      paper_item_id INTEGER,created_at INTEGER,updated_at INTEGER,
      valid INTEGER,is_paper_restore_target INTEGER);
    CREATE TABLE llm_for_zotero_paper_conversations(
      conversation_key INTEGER PRIMARY KEY,library_id INTEGER,paper_item_id INTEGER,
      webchat_session INTEGER);
    CREATE TABLE llm_for_zotero_paper_conversation_state(
      library_id INTEGER,paper_item_id INTEGER,conversation_key INTEGER);
    INSERT INTO llm_for_zotero_paper_conversation_state VALUES (1,10,102),(1,11,201),(1,12,999);
  `);
  (globalThis as { Zotero?: unknown }).Zotero = {
    DB: host.db,
    Prefs: {
      get: (key: string) => prefs.get(key),
      clear: (key: string) => prefs.delete(key),
    },
    debug: () => undefined,
  };
  const { setPluginDatabase } = await import("../../src/core/zoteroDb.ts");
  const restore = await import("../../src/shared/paperConversationRestore.ts");
  setPluginDatabase(plugin.db as never);
  try {
    addConversation(plugin.sqlite, 101, 10, "profile-default");
    addConversation(plugin.sqlite, 102, 10, "profile-default");
    addConversation(plugin.sqlite, 201, 11, "profile-default", 1);
    addConversation(plugin.sqlite, 301, 12, "profile-default");
    // The old preference points to 101, but Lite 1.2 selected 102.
    prefs.set(
      "extensions.zotero.llmforzoterolite.lastUsedPaperConversationMap",
      JSON.stringify({ "1:10": 101, "1:12": 301 }),
    );
    host.sqlite.exec("INSERT INTO deletedItems VALUES (11)");
    await restore.initializePaperRestoreSelections({
      storeReady: {
        upstream: true,
        claude_code: false,
        codex: false,
        antigravity: false,
      },
    });
    assert.equal(
      restore.getPaperRestoreTarget({
        system: "upstream",
        libraryID: 1,
        paperItemID: 10,
      }),
      102,
    );
    assert.equal(
      restore.getPaperRestoreTarget({
        system: "upstream",
        libraryID: 1,
        paperItemID: 11,
      }),
      null,
    );
    assert.equal(
      restore.getPaperRestoreTarget({
        system: "upstream",
        libraryID: 1,
        paperItemID: 12,
      }),
      301,
    );
    assert.deepEqual(
      plugin.sqlite
        .prepare(
          "SELECT legacy_conversation_key FROM llm_for_zotero_conversation_registry WHERE is_paper_restore_target = 1",
        )
        .all()
        .map((row) => row.legacy_conversation_key),
      [102, 301],
    );
    assert.deepEqual(
      host.sqlite
        .prepare(
          "SELECT name FROM sqlite_master WHERE name LIKE 'llm_for_zotero_%'",
        )
        .all(),
      [],
    );
    assert.equal(
      plugin.sqlite
        .prepare(
          "SELECT COUNT(*) AS n FROM llm_for_zotero_paper_conversation_state",
        )
        .get()?.n,
      3,
    );
    await restore.shutdownPaperRestoreSelections();
    const originalHostQuery = host.db.queryAsync;
    host.db.queryAsync = async () => {
      throw new Error("Zotero item catalog unavailable");
    };
    await restore.initializePaperRestoreSelections({
      storeReady: {
        upstream: true,
        claude_code: false,
        codex: false,
        antigravity: false,
      },
    });
    assert.deepEqual(
      plugin.sqlite
        .prepare(
          "SELECT legacy_conversation_key FROM llm_for_zotero_conversation_registry WHERE is_paper_restore_target = 1",
        )
        .all()
        .map((row) => row.legacy_conversation_key),
      [102, 301],
    );
    host.db.queryAsync = originalHostQuery;
  } finally {
    await restore.shutdownPaperRestoreSelections();
    setPluginDatabase(null);
    host.sqlite.close();
    plugin.sqlite.close();
    delete (globalThis as { Zotero?: unknown }).Zotero;
  }
});
