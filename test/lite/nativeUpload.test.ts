import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { uploadFilesForResponses } from "../../src/utils/llmClient";
import { readZoteroAttachment } from "../../src/utils/zoteroAttachment";

/** Build a mock Zotero attachment with a relocatable file and counted uploads. */
function fixture() {
  let path = "/virtual/first.pdf";
  let bytes = new TextEncoder().encode("first");
  let missing = false;
  let uploads = 0;
  let reads = 0;
  const ref = {
    library: "u:1",
    key: "ABCDEFGH",
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
  const item = {
    libraryID: 1,
    key: ref.key,
    deleted: false,
    attachmentLinkMode: 0,
    isAttachment: () => true,
    getFilePathAsync: async () => (missing ? "" : path),
  };
  (globalThis as any).Zotero = {
    Libraries: { userLibraryID: 1 },
    Users: { getCurrentUserID: () => 1, getLocalUserKey: () => "LOCAL" },
    Items: { getByLibraryAndKey: () => item },
  };
  (globalThis as any).IOUtils = {
    read: async (requested: string) => {
      reads += 1;
      assert.equal(requested, path);
      return bytes;
    },
  };
  (globalThis as any).ztoolkit = {
    getGlobal: (name: string) =>
      name === "fetch"
        ? async () => {
            uploads += 1;
            return { ok: true, json: async () => ({ id: `file-${uploads}` }) };
          }
        : undefined,
  };
  return {
    ref,
    setPath(value: string) {
      path = value;
    },
    setBytes(value: string) {
      bytes = new TextEncoder().encode(value);
    },
    setMissing(value: boolean) {
      missing = value;
    },
    uploads: () => uploads,
    reads: () => reads,
  };
}

test("native upload validates relocation and content even on a cache hit", async () => {
  const mock = fixture();
  const attachment = {
    name: "paper.pdf",
    mimeType: "application/pdf",
    zoteroAttachment: mock.ref,
  };
  const request = {
    apiBase: "https://example.invalid/v1",
    apiKey: "test",
    attachments: [attachment],
  };
  try {
    assert.deepEqual(await uploadFilesForResponses(request), ["file-1"]);
    mock.setPath("/virtual/moved.pdf");
    assert.deepEqual(await uploadFilesForResponses(request), ["file-1"]);
    assert.equal(mock.uploads(), 1);
    assert.equal(mock.reads(), 2);
    mock.setBytes("changed");
    await assert.rejects(uploadFilesForResponses(request), /changed|变化/);
    assert.equal(mock.uploads(), 1);
    mock.setMissing(true);
    await assert.rejects(uploadFilesForResponses(request), /missing|缺失/);
  } finally {
    delete (globalThis as any).Zotero;
    delete (globalThis as any).IOUtils;
    delete (globalThis as any).ztoolkit;
  }
});

test("unhashed native reference uploads changed bytes under a new cache key", async () => {
  const mock = fixture();
  const { sha256: _hash, ...ref } = mock.ref;
  const request = {
    apiBase: "https://example.invalid/v1",
    apiKey: "unhashed",
    attachments: [{ name: "paper.pdf", zoteroAttachment: ref }],
  };
  try {
    assert.deepEqual(await uploadFilesForResponses(request), ["file-1"]);
    mock.setBytes("changed");
    assert.deepEqual(await uploadFilesForResponses(request), ["file-2"]);
    assert.equal(mock.uploads(), 2);
  } finally {
    delete (globalThis as any).Zotero;
    delete (globalThis as any).IOUtils;
    delete (globalThis as any).ztoolkit;
  }
});
