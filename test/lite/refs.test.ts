import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  buildStoredMessageFilesQuery,
  readStoredMessageFilesJson,
} from "../../src/core/conversations/conversationMessageSql.ts";

/** Give the private storage code a Zotero-shaped in-memory SQLite handle. */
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

test("narrow file reads include screenshots and upstream model attachments", () => {
  const sqlite = new DatabaseSync(":memory:");
  try {
    sqlite.exec(`
      CREATE TABLE upstream (
        id INTEGER PRIMARY KEY, conversation_key INTEGER,
        screenshot_images TEXT, attachments_json TEXT,
        generated_images_json TEXT, model_attachments_json TEXT);
      CREATE TABLE runtime (
        id INTEGER PRIMARY KEY, conversation_key INTEGER,
        screenshot_images TEXT, attachments_json TEXT,
        generated_images_json TEXT);
      INSERT INTO upstream VALUES (1,1,'[{"hash":"abc"}]',NULL,NULL,'[{"textBlobHash":"def"}]');
      INSERT INTO runtime VALUES (1,1,'[{"hash":"abc"}]',NULL,NULL);
    `);
    const upstream = readStoredMessageFilesJson(
      sqlite
        .prepare(
          buildStoredMessageFilesQuery({
            tableName: "upstream",
            whereSql: "conversation_key = ?",
            includeModelAttachments: true,
          }),
        )
        .all(1),
    );
    assert.equal(upstream[0].screenshotImagesJson, '[{"hash":"abc"}]');
    assert.equal(upstream[0].modelAttachmentsJson, '[{"textBlobHash":"def"}]');
    const runtime = readStoredMessageFilesJson(
      sqlite
        .prepare(
          buildStoredMessageFilesQuery({
            tableName: "runtime",
            whereSql: "conversation_key = ?",
          }),
        )
        .all(1),
    );
    assert.equal(runtime[0].screenshotImagesJson, '[{"hash":"abc"}]');
    assert.equal(runtime[0].modelAttachmentsJson, undefined);
  } finally {
    sqlite.close();
  }
});

/** Exercise every source of attachment ownership before and after deletion. */
test("GC keeps persisted screenshot, text and agent media refs until their rows are deleted", async () => {
  const plugin = database();
  const host = database();
  const originalZotero = (globalThis as { Zotero?: unknown }).Zotero;
  (globalThis as { Zotero?: unknown }).Zotero = {
    DB: host.db,
    DataDirectory: { dir: "/tmp/lite-refs-test" },
    debug: () => undefined,
  };
  const { setPluginDatabase } = await import("../../src/core/zoteroDb.ts");
  const { collectAndDeleteUnreferencedBlobs, initAttachmentRefStore } =
    await import("../../src/utils/attachmentRefStore.ts");
  const { ensureMessageRemovalsTable } =
    await import("../../src/shared/conversationStore/messageRemovals.ts");
  setPluginDatabase(plugin.db as never);
  try {
    await initAttachmentRefStore();
    plugin.sqlite.exec(`
      CREATE TABLE llm_for_zotero_chat_messages (
        id INTEGER PRIMARY KEY, screenshot_images TEXT, attachments_json TEXT,
        model_attachments_json TEXT, generated_images_json TEXT);
      CREATE TABLE llm_for_zotero_agent_run_events (
        id INTEGER PRIMARY KEY, payload_json TEXT NOT NULL);
      CREATE TABLE llm_for_zotero_agent_tool_result_handles (
        conversation_key INTEGER, handle TEXT, content_json TEXT NOT NULL);
    `);
    await ensureMessageRemovalsTable();
    const hashes = Array.from({ length: 7 }, (_, i) =>
      String(i + 1).repeat(64),
    );
    for (const [index, hash] of hashes.entries()) {
      plugin.sqlite
        .prepare(
          `INSERT INTO llm_for_zotero_attachment_blobs
           (hash,path,size_bytes,created_at) VALUES (?,?,1,1)`,
        )
        .run(hash, `attachments/blobs/${hash}/ref-${index}`);
    }
    plugin.sqlite
      .prepare(
        `INSERT INTO llm_for_zotero_chat_messages
         (id,screenshot_images,attachments_json,model_attachments_json)
         VALUES (1,?,?,?)`,
      )
      .run(
        JSON.stringify([{ hash: hashes[0], mimeType: "image/png" }]),
        JSON.stringify([{ category: "image", contentHash: hashes[1] }]),
        JSON.stringify([{ textBlobHash: hashes[2] }]),
      );
    plugin.sqlite
      .prepare(
        `INSERT INTO llm_for_zotero_agent_run_events
         (id,payload_json) VALUES (1,?)`,
      )
      .run(
        JSON.stringify({
          nested: [
            { __liteMediaRef: { hash: hashes[3], mimeType: "image/png" } },
          ],
        }),
      );
    plugin.sqlite
      .prepare(
        `INSERT INTO llm_for_zotero_agent_tool_result_handles
         (conversation_key,handle,content_json) VALUES (1,'tool',?)`,
      )
      .run(
        JSON.stringify({
          __liteMediaRef: { hash: hashes[4], mimeType: "image/png" },
        }),
      );
    plugin.sqlite
      .prepare(
        `INSERT INTO llm_for_zotero_message_removals
         (store,conversation_key,sync_id,kind,edit_stamp,stored_json,removed_at)
         VALUES ('upstream',1,'old','carried',1,?,1)`,
      )
      .run(JSON.stringify({ generatedImages: [{ contentHash: hashes[5] }] }));
    await collectAndDeleteUnreferencedBlobs(0);
    assert.deepEqual(
      plugin.sqlite
        .prepare(
          "SELECT hash FROM llm_for_zotero_attachment_blobs ORDER BY hash",
        )
        .all()
        .map((row) => row.hash),
      hashes.slice(0, 6),
    );
    plugin.sqlite.exec(
      `DELETE FROM llm_for_zotero_chat_messages;
       DELETE FROM llm_for_zotero_agent_run_events;
       DELETE FROM llm_for_zotero_agent_tool_result_handles;
       DELETE FROM llm_for_zotero_message_removals;`,
    );
    await collectAndDeleteUnreferencedBlobs(0);
    assert.equal(
      plugin.sqlite
        .prepare(
          "SELECT COUNT(*) AS count FROM llm_for_zotero_attachment_blobs",
        )
        .get()?.count,
      0,
    );
    assert.deepEqual(
      host.sqlite
        .prepare(
          "SELECT name FROM sqlite_master WHERE name LIKE 'llm_for_zotero_%'",
        )
        .all(),
      [],
    );
  } finally {
    setPluginDatabase(null);
    plugin.sqlite.close();
    host.sqlite.close();
    (globalThis as { Zotero?: unknown }).Zotero = originalZotero;
  }
});
