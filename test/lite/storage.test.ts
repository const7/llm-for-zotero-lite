import assert from "node:assert/strict";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createPropertyTestDb } from "../../test-property/support/zoteroDb";
import { startStores } from "../../test-property/support/startStores";
import {
  getPluginDb,
  getZoteroDb,
  setPluginDatabase,
} from "../../src/core/zoteroDb";
import {
  openPrivateStorage,
  closePrivateStorage,
  markPrivateStorageReady,
} from "../../src/utils/privateStorage";
import {
  appendMessage,
  createGlobalConversation,
  loadConversation,
} from "../../src/utils/chatStore";

/** Install a file-backed Lite connection and a separate native library. */
function sandbox(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "lite-storage-"));
  const root = join(dir, "llm-for-zotero-lite");
  const path = join(root, "full.sqlite");
  const host = createPropertyTestDb();
  const prefs = new Map<string, unknown>();
  const state = { opens: 0, closes: 0 };
  const original = (globalThis as any).Zotero;
  (globalThis as any).Zotero = {
    DB: host,
    DataDirectory: { dir },
    Profile: { dir: join(dir, "profile") },
    Prefs: {
      get: (key: string) => prefs.get(key),
      set: (key: string, value: unknown) => prefs.set(key, value),
    },
    File: {
      pathToFile: (file: string) => ({
        exists: () => existsSync(file),
        isSymlink: () =>
          lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() || false,
      }),
      createDirectoryIfMissingAsync: async (file: string) =>
        mkdirSync(file, { recursive: true }),
    },
    /** Create a new handle, including an observable close operation. */
    DBConnection: function (file: string) {
      assert.equal(file, path);
      state.opens++;
      const db = createPropertyTestDb({ path: file });
      return {
        ...db,
        path: file,
        async closeDatabase() {
          state.closes++;
          db.close();
        },
      };
    },
    debug: () => undefined,
    logError: () => undefined,
    getMainWindow: () => undefined,
  };
  t.after(async () => {
    await closePrivateStorage();
    (globalThis as any).Zotero = original;
    host.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { root, path, host, state };
}

/** Reopen real stores and verify that only the private file contains data. */
test("full storage survives reopen and refuses replacement after loss", async (t) => {
  const { path, host, state } = sandbox(t);
  assert.throws(() => setPluginDatabase(host as never), /library database/);
  assert.throws(() => getPluginDb(), /not open/);
  await Promise.all([openPrivateStorage(), openPrivateStorage()]);
  await startStores();
  markPrivateStorageReady();
  const key = await createGlobalConversation(1);
  await appendMessage(key, {
    role: "user",
    text: "private message",
    timestamp: 1000,
  });
  await Promise.all([closePrivateStorage(), closePrivateStorage()]);
  assert.deepEqual(state, { opens: 1, closes: 1 });
  assert.equal(getZoteroDb(), null);
  await openPrivateStorage();
  await startStores();
  assert.equal((await loadConversation(key, 10))[0]?.text, "private message");
  await closePrivateStorage();
  renameSync(path, path + ".backup");
  await assert.rejects(openPrivateStorage(), /Missing full.sqlite/);
  assert.equal(existsSync(path), false);
  assert.deepEqual(host.all("SELECT name FROM sqlite_master"), []);
  assert.equal(host.stats.statements, 0);
});

/** Refuse accidental use of an unrelated or incomplete history before DDL. */
test("rejects a library file and closes the rejected connection", async (t) => {
  const { root, path, state } = sandbox(t);
  mkdirSync(root);
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE items(itemID INTEGER PRIMARY KEY)");
  db.close();
  await assert.rejects(openPrivateStorage(), /Unexpected database/);
  assert.deepEqual(state, { opens: 1, closes: 1 });
  const reopened = new DatabaseSync(path, { readOnly: true });
  assert.deepEqual(
    reopened
      .prepare("SELECT name FROM sqlite_master")
      .all()
      .map((row) => row.name),
    ["items"],
  );
  assert.equal(
    reopened.prepare("PRAGMA application_id").get()?.application_id,
    0,
  );
  reopened.close();
});

/** Relocate v2 private data while preserving external paths and the user's text. */
test("upgrades old absolute message paths once after a directory move", async (t) => {
  const { root, path, host } = sandbox(t);
  mkdirSync(root);
  const hash = "a".repeat(64);
  const relative = `attachments/blobs/${hash}/scan.pdf`;
  const previous = "/old/data/llm-for-zotero-lite/" + relative;
  const original = "/external/document.pdf";
  const old = new DatabaseSync(path);
  old.exec(`PRAGMA application_id=1279874117;
    PRAGMA user_version=2;
    CREATE TABLE llm_for_zotero_chat_messages (id INTEGER PRIMARY KEY, text TEXT,
      attachments_json TEXT, model_attachments_json TEXT, generated_images_json TEXT);
    CREATE TABLE llm_for_zotero_codex_messages (id INTEGER PRIMARY KEY, attachments_json TEXT);`);
  const attachments = JSON.stringify([
    { storedPath: previous, contentHash: hash },
    { storedPath: original },
  ]);
  old
    .prepare("INSERT INTO llm_for_zotero_chat_messages VALUES (1,?,?,?,?)")
    .run(
      previous,
      attachments,
      attachments,
      JSON.stringify([{ path: previous, contentHash: hash }]),
    );
  old
    .prepare("INSERT INTO llm_for_zotero_codex_messages VALUES (1,?)")
    .run(attachments);
  old.close();
  await openPrivateStorage();
  await closePrivateStorage();
  const migrated = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(
      migrated.prepare("PRAGMA user_version").get()?.user_version,
      3,
    );
    const chat = migrated
      .prepare("SELECT * FROM llm_for_zotero_chat_messages")
      .get()!;
    const codex = migrated
      .prepare("SELECT * FROM llm_for_zotero_codex_messages")
      .get()!;
    assert.equal(chat.text, previous);
    for (const list of [
      chat.attachments_json,
      chat.model_attachments_json,
      codex.attachments_json,
    ]) {
      assert.deepEqual(JSON.parse(String(list)), [
        { storedPath: relative, contentHash: hash },
        { storedPath: original },
      ]);
    }
    assert.equal(
      JSON.parse(String(chat.generated_images_json))[0].path,
      relative,
    );
    assert.equal(host.stats.statements, 0);
  } finally {
    migrated.close();
  }
});

/** Keep older histories and redirected SQLite files untouched. */
test("stops before opening a legacy history or a linked database", async (t) => {
  const { root, path, state } = sandbox(t);
  mkdirSync(root);
  const legacy = join(root, "history.sqlite");
  writeFileSync(legacy, "legacy");
  await assert.rejects(openPrivateStorage(), /Lite 1.2/);
  assert.equal(existsSync(path), false);
  await closePrivateStorage();
  renameSync(legacy, legacy + ".original");
  symlinkSync(legacy + ".original", path);
  await assert.rejects(openPrivateStorage(), /Linked Lite storage/);
  assert.equal(state.opens, 0);
});
