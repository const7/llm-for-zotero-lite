import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { createPdfPaperAttachmentResolver } from "../src/modules/contextPanel/setupHandlers/controllers/pdfPaperAttachmentResolver";
import { resolvePdfModeModelInputs } from "../src/modules/contextPanel/setupHandlers/controllers/pdfPaperModelInputController";

/** Ensure the resolver records the linked item's identity and reports missing originals. */
test("Zotero PDF stays in its library and missing originals block send", async function () {
  const previousZotero = (globalThis as any).Zotero;
  const previousIOUtils = (globalThis as any).IOUtils;
  const bytes = new Uint8Array([37, 80, 68, 70, 45, 49, 46, 55]);
  let path: string | false = "/mock/linked-paper.pdf";
  let reads = 0;
  let writes = 0;
  const item = {
    libraryID: 1,
    key: "ABCD1234",
    deleted: false,
    attachmentLinkMode: 2,
    attachmentContentType: "application/pdf",
    /** Identify the Zotero attachment item. */
    isAttachment: () => true,
    /** Resolve the current linked file path. */
    getFilePathAsync: async () => path,
  };
  (globalThis as any).Zotero = {
    Items: { get: () => item },
    Libraries: { userLibraryID: 1 },
    Users: { getCurrentUserID: () => 123 },
    Groups: {},
  };
  (globalThis as any).IOUtils = {
    /** Return only the mock PDF bytes. */
    read: async () => {
      reads += 1;
      return bytes;
    },
    /** Detect any unexpected copy of the original. */
    write: async () => {
      writes += 1;
    },
  };
  try {
    const resolver = createPdfPaperAttachmentResolver();
    const contexts = [{ itemId: 9, contextItemId: 10, title: "Test paper" }];
    const [attachment] = await resolver.resolvePdfPaperAttachments(contexts);
    assert.equal(reads, 1);
    assert.equal(writes, 0);
    assert.equal(attachment.storedPath, "/mock/linked-paper.pdf");
    assert.equal(attachment.contentHash, undefined);
    assert.deepEqual(attachment.zoteroAttachment, {
      library: "u:123",
      key: "ABCD1234",
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });

    path = false;
    const statuses: Array<{ message: string; level: string }> = [];
    const result = await resolvePdfModeModelInputs({
      deps: {
        setStatusMessage: (message, level) => statuses.push({ message, level }),
        isScreenshotUnsupportedModel: () => false,
        getModelPdfSupport: () => "native",
        resolvePdfPaperAttachments: resolver.resolvePdfPaperAttachments,
        resolveLocalPdfResources: async () => [],
        renderPdfPagesAsImages: async () => [],
        uploadPdfForProvider: async () => null,
        resolvePdfBytes: resolver.resolvePdfBytes,
      },
      paperContexts: contexts,
      selectedBaseFiles: [],
      selectedImageCountForBudget: 0,
      profile: { model: "mock" },
      currentModelName: "mock",
    });
    assert.equal(result.ok, false);
    assert.deepEqual(statuses.at(-1), {
      message: "The selected Zotero PDF attachment is missing.",
      level: "error",
    });
    assert.equal(writes, 0);
  } finally {
    (globalThis as any).Zotero = previousZotero;
    (globalThis as any).IOUtils = previousIOUtils;
  }
});
