import assert from "node:assert/strict";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  resolveAttachmentPath,
  toRelativeAttachmentPath,
} from "../../src/utils/liteAttachmentPaths.ts";

/** Create a private SQLite handle with the methods used by the blob catalog. */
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
        const value = await work();
        sqlite.exec("COMMIT");
        return value;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  };
  return { sqlite, db };
}

/** Install synthetic Zotero and file APIs under a disposable directory. */
function sandbox(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), "lite-attachment-paths-"));
  const originalZotero = (globalThis as { Zotero?: unknown }).Zotero;
  const originalIOUtils = (globalThis as { IOUtils?: unknown }).IOUtils;
  (globalThis as { Zotero?: unknown }).Zotero = {
    DataDirectory: { dir: root },
    File: {
      pathToFile: (path: string) => ({
        exists: () => existsSync(path),
        isSymlink: () => lstatSync(path).isSymbolicLink(),
      }),
    },
    debug: () => undefined,
  };
  (globalThis as { IOUtils?: unknown }).IOUtils = {
    exists: async (path: string) => existsSync(path),
    read: async (path: string) => new Uint8Array(readFileSync(path)),
    write: async (path: string, bytes: Uint8Array) =>
      writeFileSync(path, bytes),
    remove: async (path: string) => rmSync(path, { force: true }),
    makeDirectory: async (path: string) => mkdirSync(path, { recursive: true }),
  };
  t.after(() => {
    (globalThis as { Zotero?: unknown }).Zotero = originalZotero;
    (globalThis as { IOUtils?: unknown }).IOUtils = originalIOUtils;
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

test("blob references relocate old roots and reject outside or linked paths", async (t) => {
  const root = sandbox(t);
  const hash = "a".repeat(64);
  const relative = `attachments/blobs/${hash}/scan.png`;
  const current = join(root, "llm-for-zotero-lite", ...relative.split("/"));
  assert.equal(toRelativeAttachmentPath(relative, hash), relative);
  assert.equal(toRelativeAttachmentPath(current, hash), relative);
  assert.equal(
    toRelativeAttachmentPath(
      `/old/library/llm-for-zotero-lite/${relative}`,
      hash,
    ),
    relative,
  );
  assert.equal(
    toRelativeAttachmentPath(
      `\\\\server\\share\\llm-for-zotero-lite\\${relative.replaceAll("/", "\\")}`,
      hash,
    ),
    relative,
  );
  assert.equal(
    resolveAttachmentPath(`/old/library/llm-for-zotero-lite/${relative}`, hash),
    current,
  );
  for (const invalid of [
    "/tmp/user-file.png",
    `attachments/blobs/${hash}/../user-file`,
    `attachments/blobs/${hash}/scan.png/other`,
    `attachments/blobs/${"b".repeat(64)}/scan.png`,
    `attachments/blobs/${hash}/CON:evil`,
    `attachments/blobs/${hash}/CON.png`,
  ]) {
    assert.throws(() => toRelativeAttachmentPath(invalid, hash));
    assert.throws(() => resolveAttachmentPath(invalid, hash));
  }
  const outside = join(root, "outside");
  mkdirSync(outside);
  const blobRoot = join(root, "llm-for-zotero-lite", "attachments", "blobs");
  mkdirSync(blobRoot, { recursive: true });
  symlinkSync(outside, join(blobRoot, hash));
  assert.throws(() => resolveAttachmentPath(relative, hash), /Linked/);
  const { ensureAttachmentBlobFromPath } =
    await import("../../src/services/attachmentStorage.ts");
  await assert.rejects(
    ensureAttachmentBlobFromPath(
      `attachments/blobs/${hash}/../outside`,
      "outside",
    ),
    /Invalid managed attachment source/,
  );
});

test("catalog migration stores relative paths and never deletes outside files", async (t) => {
  const root = sandbox(t);
  const plugin = database();
  const host = database();
  const zotero = (globalThis as { Zotero: { DB?: unknown } }).Zotero;
  zotero.DB = host.db;
  const { setPluginDatabase } = await import("../../src/core/zoteroDb.ts");
  const {
    ensureAttachmentBlobCatalog,
    findAttachmentBlobPath,
    persistAttachmentBlob,
    removeAttachmentFile,
  } = await import("../../src/services/attachmentStorage.ts");
  const bytes = new TextEncoder().encode("kept image bytes");
  const hash = Buffer.from(
    await crypto.subtle.digest("SHA-256", bytes),
  ).toString("hex");
  const relative = `attachments/blobs/${hash}/scan.png`;
  const current = join(root, "llm-for-zotero-lite", ...relative.split("/"));
  mkdirSync(join(root, "llm-for-zotero-lite", "attachments", "blobs", hash), {
    recursive: true,
  });
  writeFileSync(current, bytes);
  const outside = join(root, "user-original.png");
  writeFileSync(outside, bytes);
  plugin.sqlite.exec(`
    CREATE TABLE llm_for_zotero_attachment_blobs (
      hash TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE,
      size_bytes INTEGER NOT NULL, created_at INTEGER NOT NULL);
  `);
  plugin.sqlite
    .prepare("INSERT INTO llm_for_zotero_attachment_blobs VALUES (?,?,?,1)")
    .run(hash, `/old/library/llm-for-zotero-lite/${relative}`, bytes.length);
  setPluginDatabase(plugin.db as never);
  try {
    await ensureAttachmentBlobCatalog();
    await ensureAttachmentBlobCatalog();
    assert.equal(
      plugin.sqlite
        .prepare(
          "SELECT path FROM llm_for_zotero_attachment_blobs WHERE hash = ?",
        )
        .get(hash)?.path,
      relative,
    );
    assert.equal(await findAttachmentBlobPath(hash), current);
    assert.equal(
      (await persistAttachmentBlob("scan.png", bytes)).storedPath,
      current,
    );
    await assert.rejects(removeAttachmentFile(outside));
    assert.equal(existsSync(outside), true);
    await removeAttachmentFile(relative);
    assert.equal(existsSync(current), false);
  } finally {
    setPluginDatabase(null);
    plugin.sqlite.close();
    host.sqlite.close();
  }
});

test("catalog migration rejects a hash mismatch without rewriting rows", async (t) => {
  sandbox(t);
  const plugin = database();
  const host = database();
  (globalThis as { Zotero: { DB?: unknown } }).Zotero.DB = host.db;
  const { setPluginDatabase } = await import("../../src/core/zoteroDb.ts");
  const { ensureAttachmentBlobCatalog } =
    await import("../../src/services/attachmentStorage.ts");
  const hash = "a".repeat(64);
  const other = "b".repeat(64);
  const invalid = `/old/library/llm-for-zotero-lite/attachments/blobs/${other}/wrong.png`;
  plugin.sqlite.exec(`
    CREATE TABLE llm_for_zotero_attachment_blobs (
      hash TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE,
      size_bytes INTEGER NOT NULL, created_at INTEGER NOT NULL);
  `);
  plugin.sqlite
    .prepare("INSERT INTO llm_for_zotero_attachment_blobs VALUES (?,?,1,1)")
    .run(hash, invalid);
  setPluginDatabase(plugin.db as never);
  try {
    await assert.rejects(ensureAttachmentBlobCatalog(), /hash/);
    assert.equal(
      plugin.sqlite
        .prepare(
          "SELECT path FROM llm_for_zotero_attachment_blobs WHERE hash = ?",
        )
        .get(hash)?.path,
      invalid,
    );
  } finally {
    setPluginDatabase(null);
    plugin.sqlite.close();
    host.sqlite.close();
  }
});
