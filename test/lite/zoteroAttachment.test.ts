import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  normalizeZoteroAttachment,
  storedPdfContext,
  reopenedPdfContext,
  readZoteroAttachment,
  resolveZoteroAttachmentPath,
  zoteroAttachmentForItem,
} from "../../src/utils/zoteroAttachment";

/** Make a mock Zotero file attachment with its current key and path. */
function attachment(
  libraryID: number,
  key: string,
  mode = 0,
  path = "/current/file.pdf",
) {
  return {
    libraryID,
    key,
    deleted: false,
    attachmentLinkMode: mode,
    isAttachment: () => true,
    getFilePathAsync: async () => path,
  };
}

/** Resolve only the named library and reject changed or unavailable file content. */
test("stable Zotero attachment references keep library identity and verify bytes", async () => {
  const original = attachment(1, "ABCDEFGH");
  const group = attachment(10, "ABCDEFGH", 1, "/group/snapshot.html");
  const items = new Map([
    [`1:ABCDEFGH`, original],
    [`10:ABCDEFGH`, group],
  ]);
  let lookedUp = "";
  (globalThis as { Zotero?: unknown }).Zotero = {
    Libraries: { userLibraryID: 1 },
    Users: { getCurrentUserID: () => 42, getLocalUserKey: () => "LOCALKEY" },
    Groups: {
      getGroupIDFromLibraryID: (id: number) => (id === 10 ? 700 : 0),
      getLibraryIDFromGroupID: (id: number) => (id === 700 ? 10 : 0),
    },
    Items: {
      getByLibraryAndKey: (libraryID: number, key: string) => {
        lookedUp = `${libraryID}:${key}`;
        return items.get(lookedUp);
      },
    },
  };
  try {
    const bytes = new TextEncoder().encode("original PDF");
    const hash = createHash("sha256").update(bytes).digest("hex");
    const ref = zoteroAttachmentForItem(
      original as unknown as Zotero.Item,
      hash,
    );
    assert.deepEqual(ref, { library: "u:42", key: "ABCDEFGH", sha256: hash });
    assert.equal(await resolveZoteroAttachmentPath(ref), "/current/file.pdf");
    assert.equal(lookedUp, "1:ABCDEFGH");
    const pdf = Object.assign(original, {
      id: 12,
      parentID: 11,
      attachmentContentType: "application/pdf",
    });
    const scope = globalThis as any;
    scope.Zotero.Items.get = (id: number) => (id === pdf.id ? pdf : undefined);
    const selected = storedPdfContext({
      itemId: 11,
      contextItemId: 12,
      title: "Paper",
    });
    assert.deepEqual(selected.zoteroAttachment, {
      library: "u:42",
      key: original.key,
    });
    pdf.id = 992;
    pdf.parentID = 991;
    const reopened = reopenedPdfContext(selected);
    assert.equal(reopened.contextItemId, 992);
    assert.equal(reopened.itemId, 991);
    assert.deepEqual(reopened.zoteroAttachment, selected.zoteroAttachment);
    assert.deepEqual(await readZoteroAttachment(ref, async () => bytes), {
      path: "/current/file.pdf",
      bytes,
    });
    await assert.rejects(
      readZoteroAttachment(ref, async () => new Uint8Array([0])),
      /内容已变化/,
    );
    assert.deepEqual(zoteroAttachmentForItem(group as unknown as Zotero.Item), {
      library: "g:700",
      key: "ABCDEFGH",
    });
    assert.equal(
      await resolveZoteroAttachmentPath({ library: "g:700", key: "ABCDEFGH" }),
      "/group/snapshot.html",
    );
    await assert.rejects(
      resolveZoteroAttachmentPath({ library: "g:701", key: "ABCDEFGH" }),
      /群组库不可用/,
    );
    await assert.rejects(
      resolveZoteroAttachmentPath({ library: "u:99", key: "ABCDEFGH" }),
      /身份已变化/,
    );
    assert.throws(
      () =>
        normalizeZoteroAttachment({
          library: "u:42",
          key: "ABCDEFGH",
          storedPath: "/private",
        }),
      /Invalid/,
    );
    const missing = attachment(1, "QRSTUVWX", 0, "");
    items.set("1:QRSTUVWX", missing);
    await assert.rejects(
      resolveZoteroAttachmentPath({ library: "u:42", key: "QRSTUVWX" }),
      /文件缺失/,
    );
    missing.deleted = true;
    await assert.rejects(
      resolveZoteroAttachmentPath({ library: "u:42", key: "QRSTUVWX" }),
      /已删除或不再是附件/,
    );
  } finally {
    delete (globalThis as { Zotero?: unknown }).Zotero;
  }
});
