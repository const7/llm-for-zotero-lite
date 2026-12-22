import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkPrivateDatabase } from "../../scripts/check-private-database";

/** Prove that new upstream host access fails the same check used during packaging. */
test("the build rejects new host DB references, including aliases", (t) => {
  checkPrivateDatabase(process.cwd());
  const root = mkdtempSync(join(tmpdir(), "lite-guard-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "src"));
  mkdirSync(join(root, "addon"));
  writeFileSync(
    join(root, "src", "upstream.ts"),
    [
      'Zotero.DB.queryAsync("CREATE TABLE llm_for_zotero_accidental (id)")',
      "const { DB: library } = Zotero",
      'const connection = globalThis.Zotero?.["DB"]',
      'new Zotero.DBConnection("zotero")',
      "// Zotero.DB in a comment is harmless",
    ].join("\n"),
  );
  assert.throws(
    () => checkPrivateDatabase(root),
    (error: Error) => {
      for (const line of [1, 2, 3, 4])
        assert.ok(error.message.includes("src/upstream.ts:" + line + " "));
      assert.ok(!error.message.includes("src/upstream.ts:5 "));
      return true;
    },
  );
});

/** Prevent regressions through native APIs even in rarely used repair and cleanup code. */
test("the Lite sync boundary rejects native host mutations and sync scheduling", (t) => {
  const root = mkdtempSync(join(tmpdir(), "lite-sync-guard-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "addon"));
  for (const service of ["sync", "mineru"]) {
    const folder = join(root, "src", "services", service);
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(folder, "sync.ts"),
      [
        "new Zotero.Collection()",
        "Zotero.Attachments.importFromFile({})",
        "item.saveTx()",
        'item["eraseTx"]()',
        "item.attachmentSyncState = 1",
        "Zotero.Sync.Runner.sync()",
        "const { trashTx } = Zotero.Items",
        "Zotero.DB.queryAsync('UPDATE items SET deleted=1')",
        "Zotero.Items.getByLibraryAndKey(1, key)",
      ].join("\n"),
    );
  }
  assert.throws(
    () => checkPrivateDatabase(root),
    (error: Error) => {
      for (const service of ["sync", "mineru"]) {
        const file = `src/services/${service}/sync.ts:`;
        for (let line = 1; line <= 8; line++)
          assert.ok(error.message.includes(file + line + " "), error.message);
        assert.ok(!error.message.includes(file + "9 "));
      }
      return true;
    },
  );
});
