import assert from "node:assert/strict";
import { World } from "./harness/world";

describe("Lite sync storage boundary", function () {
  this.timeout(120_000);

  it("keeps conversation tables outside Zotero's database", async function () {
    const world = await World.create(["A"], { syncOn: false });
    try {
      const boundary = await world.computers.A.call<{
        host: string[];
        plugin: string[];
      }>("storageBoundary");
      assert.deepEqual(boundary.host, []);
      assert.ok(boundary.plugin.includes("llm_for_zotero_chat_messages"));
      assert.ok(boundary.plugin.includes("llm_for_zotero_codex_messages"));
    } finally {
      await world.stop();
    }
  });
});
