import { test } from "node:test";
import assert from "node:assert/strict";
import { getPluginDb } from "../src/core/zoteroDb";
import { installPropertyTestZotero } from "./support/zoteroDb";

test("plugin storage cannot create tables in Zotero's library", async () => {
  const plugin = installPropertyTestZotero();
  try {
    const host = (globalThis as unknown as { Zotero: { DB: typeof plugin } })
      .Zotero.DB;
    assert.notEqual(getPluginDb(), host);
    await getPluginDb().queryAsync(
      "CREATE TABLE llm_for_zotero_test (id INTEGER)",
    );
    assert.equal(
      plugin.all(
        "SELECT name FROM sqlite_master WHERE name = 'llm_for_zotero_test'",
      ).length,
      1,
    );
    assert.equal(
      host.all(
        "SELECT name FROM sqlite_master WHERE name = 'llm_for_zotero_test'",
      ).length,
      0,
    );
  } finally {
    plugin.close();
  }
  assert.throws(() => getPluginDb(), /not open/);
});
