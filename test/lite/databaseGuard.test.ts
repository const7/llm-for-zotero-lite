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
