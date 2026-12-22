import "./hostSurfaceBootstrap";
import { messageMediaReader } from "../src/utils/messageMedia";
import { createPdfPaperAttachmentResolver } from "../src/modules/contextPanel/setupHandlers/controllers/pdfPaperAttachmentResolver";
import { readZoteroAttachment } from "../src/utils/zoteroAttachment";
import { readAttachmentBytes } from "../src/services/attachmentStorage";
import { assert } from "chai";
import { config } from "../package.json";
import { LITE_SHORTCUT_DEFAULTS } from "../src/modules/contextPanel/liteShortcutDefaults";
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

  /** Round-trip an actual Zotero PDF without adopting it into the file catalog. */
  it("references the Zotero attachment key and keeps the PDF out of Lite", async function () {
    const api: WorkflowTestApi = (Zotero as any)[config.addonInstance].api
      .workflowTest;
    await api.reset();
    const paper = await api.createPaperWithPdfFixture({
      title: "Native PDF identity",
      pages: ["Original PDF content"],
    });
    try {
      const attachment = Zotero.Items.get(paper.pdfAttachmentId);
      const [pdf] =
        await createPdfPaperAttachmentResolver().resolvePdfPaperAttachments([
          {
            itemId: paper.parentItemId,
            contextItemId: paper.pdfAttachmentId,
            title: "Native PDF identity",
          },
        ]);
      assert.equal(pdf.zoteroAttachment?.key, attachment.key);
      assert.notEqual(
        pdf.zoteroAttachment?.key,
        Zotero.Items.get(paper.parentItemId).key,
      );
      assert.match(pdf.zoteroAttachment!.sha256!, /^[0-9a-f]{64}$/);
      const panel = await api.renderPanelForItem(paper.parentItemId);
      const body = Zotero.getMainWindow().document.querySelector(
        `[data-workflow-panel-id="${panel.panelId}"]`,
      )!;
      const turn = {
        role: "user" as const,
        text: "Use the original",
        timestamp: Date.now(),
        attachments: [pdf],
        modelAttachments: [pdf],
      };
      const key = await api.seedMountedPanelConversationTurns(body, [turn]);
      const db = getTestPluginDb();
      const rows = await db.queryAsync(
        "SELECT attachments_json AS files, model_attachments_json AS model FROM llm_for_zotero_chat_messages WHERE conversation_key=? AND timestamp=?",
        [key, turn.timestamp],
      );
      for (const json of [rows?.[0].files, rows?.[0].model]) {
        const [record] = JSON.parse(String(json));
        assert.deepEqual(record.zoteroAttachment, pdf.zoteroAttachment);
        assert.notProperty(record, "storedPath");
        assert.notProperty(record, "contentHash");
        const reopened = await messageMediaReader().attachments([record]);
        assert.equal(
          reopened?.[0].storedPath,
          await attachment.getFilePathAsync(),
        );
        const original = await readZoteroAttachment(
          record.zoteroAttachment,
          readAttachmentBytes,
        );
        assert.equal(original.bytes.byteLength, pdf.sizeBytes);
      }
      assert.equal(
        Number(
          await db.valueQueryAsync(
            "SELECT COUNT(*) FROM llm_for_zotero_attachment_blobs WHERE hash=?",
            [pdf.zoteroAttachment!.sha256!],
          ),
        ),
        0,
      );
    } finally {
      await api.reset();
      await api.cleanupFixture(paper);
    }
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

  /** Exercise the actual panel, including a subsequent user override. */
  it("renders the three Lite defaults once and preserves later edits", async function () {
    const api: WorkflowTestApi = (Zotero as any)[config.addonInstance].api
      .workflowTest;
    await api.reset();
    const paper = await api.createPaperWithPdfFixture({
      title: "Lite defaults",
      pages: ["Disposable paper"],
    });
    const pref = config.prefsPrefix + ".shortcuts";
    const previous = Zotero.Prefs.get(pref, true);
    try {
      for (const custom of [false, true]) {
        if (custom)
          Zotero.Prefs.set(
            pref,
            JSON.stringify({ summarize: "Edited summary" }),
            true,
          );
        else Zotero.Prefs.clear(pref, true);
        const panel = await api.renderPanelForItem(paper.parentItemId);
        const body = Zotero.getMainWindow().document.querySelector(
          `[data-workflow-panel-id="${panel.panelId}"]`,
        )!;
        for (
          let attempt = 0;
          attempt < 100 && !body.querySelector(".llm-shortcut-btn");
          attempt++
        )
          await Zotero.Promise.delay(50);
        for (const [id, expected] of Object.entries(LITE_SHORTCUT_DEFAULTS)) {
          const buttons = body.querySelectorAll<HTMLElement>(
            `.llm-shortcut-btn[data-shortcut-id="${id}"]`,
          );
          assert.lengthOf(buttons, 1, id);
          assert.equal(buttons[0].dataset.label, expected.label);
          assert.equal(
            buttons[0].dataset.prompt,
            custom && id === "summarize" ? "Edited summary" : expected.prompt,
          );
        }
        await api.reset();
      }
    } finally {
      if (previous === undefined) Zotero.Prefs.clear(pref, true);
      else Zotero.Prefs.set(pref, previous as string, true);
      await api.reset();
      await api.cleanupFixture(paper);
    }
  });
});
