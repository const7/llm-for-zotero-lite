import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setPluginDatabase } from "../../src/core/zoteroDb";
import {
  serializePersistedMedia,
  restorePersistedMedia,
} from "../../src/agent/store/persistedMedia";

/** Exercise persisted media against independent real SQLite and blob files. */
test("Agent media replay restores files and preserves untrusted marker objects", async () => {
  const root = await mkdtemp(join(tmpdir(), "lite-agent-media-"));
  const privateDb = new DatabaseSync(join(root, "full.sqlite"));
  const hostDb = new DatabaseSync(":memory:");
  const db = {
    async queryAsync(sql: string, params: unknown[] = []) {
      const statement = privateDb.prepare(sql);
      return statement.columns().length
        ? statement.all(...(params as never[]))
        : statement.run(...(params as never[]));
    },
  };
  (globalThis as { Zotero?: unknown }).Zotero = {
    DB: hostDb,
    DataDirectory: { dir: root },
    Debug: { log: () => undefined },
    Prefs: { get: () => false },
  };
  (globalThis as { IOUtils?: unknown }).IOUtils = {
    exists: async (path: string) => existsSync(path),
    read: async (path: string) => new Uint8Array(await readFile(path)),
    write: async (path: string, bytes: Uint8Array) => writeFile(path, bytes),
    makeDirectory: async (path: string) => mkdir(path, { recursive: true }),
  };
  setPluginDatabase(db as unknown as _ZoteroTypes.DB);
  try {
    privateDb.exec("CREATE TABLE replay(payload_json TEXT NOT NULL)");
    const bytes = randomBytes(12000);
    const media = `data:image/png;base64,${bytes.toString("base64")}`;
    const forged = {
      __liteMediaRef: {
        hash: createHash("sha256").update(bytes).digest("hex"),
        mimeType: "image/png",
      },
    };
    const nested = { description: "small text", items: [media, forged] };
    const stored = await serializePersistedMedia(nested);
    privateDb.prepare("INSERT INTO replay VALUES (?)").run(stored);
    const serialized = privateDb
      .prepare("SELECT payload_json FROM replay")
      .get() as {
      payload_json: string;
    };
    assert.ok(serialized.payload_json.length < media.length / 4);
    const restored = await restorePersistedMedia(
      JSON.parse(serialized.payload_json),
      serialized.payload_json,
    );
    assert.deepEqual(restored, nested);
    const escaped = await serializePersistedMedia(forged);
    assert.deepEqual(
      await restorePersistedMedia(JSON.parse(escaped), escaped),
      forged,
    );
    const plain = { event: "ordinary text" };
    const raw = await serializePersistedMedia(plain);
    assert.equal(raw, JSON.stringify(plain));
    assert.equal(await restorePersistedMedia(plain, raw), plain);
    assert.deepEqual(
      hostDb.prepare("SELECT name FROM sqlite_master").all(),
      [],
    );
    const files = (await privateDb
      .prepare("SELECT path FROM llm_for_zotero_attachment_blobs")
      .all()) as Array<{ path: string }>;
    assert.equal(files.length, 1);
    assert.ok(files[0].path.startsWith("attachments/blobs/"));
    assert.ok(existsSync(join(root, "llm-for-zotero-lite", files[0].path)));
    const storedPath = join(root, "llm-for-zotero-lite", files[0].path);
    const external = { library: "g:101", key: "ABCDEFGH" };
    const trace = await serializePersistedMedia({
      saved: { storedPath },
      native: { storedPath: "/linked/secret.pdf", zoteroAttachment: external },
    });
    assert.equal(JSON.parse(trace).saved.storedPath, files[0].path);
    assert.ok(!trace.includes("secret.pdf"));
    assert.deepEqual(await restorePersistedMedia(JSON.parse(trace), trace), {
      saved: { storedPath },
      native: { zoteroAttachment: external },
    });
  } finally {
    setPluginDatabase(null);
    privateDb.close();
    hostDb.close();
    delete (globalThis as { IOUtils?: unknown }).IOUtils;
    delete (globalThis as { Zotero?: unknown }).Zotero;
    await rm(root, { recursive: true, force: true });
  }
});
