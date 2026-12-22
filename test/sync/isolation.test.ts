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

/** Sync calls exercise the real worker with a read-only host and native write traps. */
describe("Lite DAV engine recovery", function () {
  this.timeout(60000);

  it("recovers a lost PUT response without forking the device, losing a chat or touching the host", async function () {
    const world = await World.create(["A", "B"]);
    try {
      const { A, B } = world.computers;
      await world.settle();
      const id = await A.call<string>("computerId");
      const key = await world.newChat(A, [["after disconnect", "still local"]]);
      await A.call("sendPicture", {
        key,
        question: "figure",
        answer: "retained",
        at: await world.later(),
        bytes: 4096,
      });
      await A.call("davFault", { method: "PUT", status: 0, interrupt: true });
      const failed = await A.call<{ state: string; message: string }>("cycle");
      assert.equal(failed.state, "problem");
      assert.doesNotMatch(failed.message, /fixture-secret|example.invalid/);
      await world.settle();
      assert.equal(await A.call("computerId"), id);
      await world.assertConverged();
      await world.assertEverywhere("after disconnect");
      await world.assertPicturesEverywhere();
      assert.equal(world.net.itemsTitled("devices/").length, 2);
      for (const computer of [A, B]) {
        const seen = await computer.call<{
          hostWriteAttempts: number;
          requests: string[];
        }>("davStatus");
        assert.equal(seen.hostWriteAttempts, 0);
        assert.ok(seen.requests.length > 0);
        assert.ok(
          seen.requests.every((request) =>
            request.includes(
              "https://example.invalid/dav/llm-for-zotero-lite/",
            ),
          ),
        );
        assert.deepEqual(
          (await computer.call<{ host: string[] }>("storageBoundary")).host,
          [],
        );
      }
    } finally {
      await world.stop();
    }
  });

  it("stops before opt-in on a permission error and retries only on user request", async function () {
    const world = await World.create(["A"], { syncOn: false });
    try {
      const { A } = world.computers;
      await world.newChat(A, [["do not upload", "local"]]);
      await A.call("davFault", { method: "PROPFIND", status: 403 });
      await assert.rejects(A.call("turnSyncOn"), /403/);
      assert.equal((await A.cycle()).state, "off");
      const seen = await A.call<{
        requests: string[];
        keys: string[];
        hostWriteAttempts: number;
      }>("davStatus");
      assert.equal(seen.requests.length, 1);
      assert.deepEqual(seen.keys, []);
      assert.equal(seen.hostWriteAttempts, 0);
      await A.turnSyncOn();
      await world.settle();
      assert.equal(world.net.itemsTitled("devices/").length, 1);
    } finally {
      await world.stop();
    }
  });
});
