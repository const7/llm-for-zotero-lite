import "./hostSurfaceBootstrap";
import { messageMediaReader } from "../src/utils/messageMedia";
import { assert } from "chai";
import { config } from "../package.json";
import type { WorkflowTestApi } from "../src/modules/contextPanel/workflowTestTypes";
import { getTestPluginDb } from "./helpers/pluginDatabase";

/** Check the installed Lite build against a disposable Zotero profile. */
describe("Lite storage and paper prompts", function () {
  this.timeout(60000);

  /** Inspect both live schemas after startup. */
  it("keeps all private tables outside zotero.sqlite", async function () {
    assert.include(Zotero.DataDirectory.dir, ".scaffold/test/data");
    const db = getTestPluginDb();
    assert.match(db.path, /llm-for-zotero-lite[/\\]full\.sqlite$/);
    const catalog =
      "SELECT name FROM sqlite_master WHERE name GLOB 'llm_for_zotero_*' OR name GLOB 'zoterollm_*'";
    assert.isEmpty(await Zotero.DB.queryAsync(catalog));
    assert.include(
      (await db.queryAsync(catalog))!.map((row) => String(row.name)),
      "llm_for_zotero_chat_messages",
    );
    assert.isEmpty(
      await db.queryAsync(
        "SELECT name FROM sqlite_master WHERE name IN ('items', 'libraries')",
      ),
    );
  });

  /** Save a real panel turn, then load its two images from the same file. */
  it("stores the screenshot bytes once on disk and renders both references", async function () {
    const api: WorkflowTestApi = (Zotero as any)[config.addonInstance].api
      .workflowTest;
    await api.reset();
    const paper = await api.createPaperWithPdfFixture({
      title: "Media storage",
      pages: ["Disposable paper"],
    });
    try {
      const panel = await api.renderPanelForItem(paper.parentItemId);
      const body = Zotero.getMainWindow().document.querySelector(
        `[data-workflow-panel-id="${panel.panelId}"]`,
      )!;
      const image =
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
      const turn = {
        role: "user" as const,
        text: "image persistence",
        timestamp: Date.now(),
        screenshotImages: [image, image],
      };
      const key = await api.seedMountedPanelConversationTurns(body, [turn]);
      const db = getTestPluginDb();
      const rows = await db.queryAsync(
        "SELECT screenshot_images AS images FROM llm_for_zotero_chat_messages WHERE conversation_key=? AND timestamp=?",
        [key, turn.timestamp],
      );
      const json = String(rows?.[0].images);
      assert.notInclude(json, "base64,");
      const refs = JSON.parse(json);
      assert.lengthOf(refs, 2);
      assert.match(refs[0].hash, /^[a-f0-9]{64}$/);
      assert.equal(refs[0].hash, refs[1].hash);
      const [file] = (await db.queryAsync(
        "SELECT path FROM llm_for_zotero_attachment_blobs WHERE hash=?",
        [refs[0].hash],
      ))!;
      assert.match(String(file.path), /^attachments\/blobs\/[0-9a-f]{64}\//);
      assert.equal(
        Number(
          await db.valueQueryAsync(
            "SELECT COUNT(*) FROM llm_for_zotero_attachment_blobs WHERE hash=?",
            [refs[0].hash],
          ),
        ),
        1,
      );
      assert.deepEqual(await messageMediaReader().screenshots(json), [
        image,
        image,
      ]);
    } finally {
      await api.reset();
      await api.cleanupFixture(paper);
    }
  });
});
