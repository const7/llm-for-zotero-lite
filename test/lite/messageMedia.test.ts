import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { installPropertyTestZotero } from "../../test-property/support/zoteroDb";
import { startStores } from "../../test-property/support/startStores";
import {
  appendMessage,
  createGlobalConversation,
  loadConversation,
  updateLatestUserMessage,
  updateLatestAssistantMessage,
} from "../../src/utils/chatStore";
import {
  createCodexGlobalConversation,
  appendCodexMessage,
  loadCodexConversation,
  updateLatestCodexUserMessage,
} from "../../src/codexAppServer/store";
import { conversationRepository } from "../../src/core/conversations/repository";
import { messageFileHashes } from "../../src/services/attachmentStorage";
import { collectAndDeleteUnreferencedBlobs } from "../../src/utils/attachmentRefStore";

/** Exercise both stores, retry, projection, shared ownership and GC with disk I/O. */
test("screenshots and large attachments survive round trips without inline copies", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "lite-media-"));
  const db = installPropertyTestZotero({ path: join(root, "full.sqlite") });
  const scope = globalThis as any;
  scope.Zotero.DataDirectory.dir = root;
  scope.IOUtils = {
    exists: async (path: string) => existsSync(path),
    read: async (path: string) => new Uint8Array(await readFile(path)),
    write: async (path: string, bytes: Uint8Array) => writeFile(path, bytes),
    makeDirectory: async (path: string) => mkdir(path, { recursive: true }),
    remove: async (path: string) => rm(path, { force: true, recursive: true }),
  };
  t.after(async () => {
    db.close();
    delete scope.IOUtils;
    await rm(root, { recursive: true, force: true });
  });
  await startStores();
  const key = await createGlobalConversation(1);
  const codex = (await createCodexGlobalConversation(1))!.conversationKey;
  const bytes = randomBytes(160000);
  const hash = createHash("sha256").update(bytes).digest("hex");
  const image = "data:image/png;base64," + bytes.toString("base64");
  const preview =
    "data:image/jpeg;base64," + randomBytes(9000).toString("base64");
  const textContent = "\uFEFF" + "素材\n".repeat(20000);
  const file = {
    id: "pic",
    name: "capture.png",
    category: "image" as const,
    mimeType: "image/png",
    imageDataUrl: image,
    sizeBytes: bytes.length,
  };
  const message = {
    role: "user" as const,
    text: "look",
    timestamp: 1,
    screenshotImages: [image, image],
    attachments: [
      file,
      {
        id: "doc",
        name: "text.txt",
        category: "text" as const,
        mimeType: "text/plain",
        textContent,
        sizeBytes: 140000,
      },
      { ...file, id: "with-preview", contentHash: hash, imageDataUrl: preview },
    ],
    modelAttachments: [file],
  };
  await appendMessage(key, message);
  await appendCodexMessage(codex, message);
  await appendMessage(key, { role: "assistant", text: "done", timestamp: 2 });
  await updateLatestAssistantMessage(key, {
    timestamp: 2,
    text: "done",
    generatedImages: [{ id: "generated", src: image }],
  });
  assert.equal(
    (await loadConversation(key, 10))[1].generatedImages?.[0]?.contentHash,
    hash,
  );
  for (const table of [
    "llm_for_zotero_chat_messages",
    "llm_for_zotero_codex_messages",
  ]) {
    const stored = JSON.stringify(db.all("SELECT * FROM " + table));
    assert.ok(stored.includes(hash));
    assert.ok(!stored.includes("base64,"));
    assert.ok(!stored.includes(root));
    assert.ok(stored.includes("attachments/blobs/"));
    assert.ok(stored.length < 8192, "only small references are stored");
  }
  const files = db.all("SELECT hash,path FROM llm_for_zotero_attachment_blobs");
  assert.equal(files.length, 3);
  const relative = String(files.find((row) => row.hash === hash)?.path);
  assert.ok(relative.startsWith("attachments/blobs/"));
  const path = join(root, "llm-for-zotero-lite", relative);
  assert.deepEqual(await readFile(path), bytes);
  for (const entry of [
    (await loadConversation(key, 10))[0],
    (await loadCodexConversation(codex, 10))[0],
  ]) {
    assert.ok(
      entry.screenshotImages?.length === 2 &&
        entry.screenshotImages.every((url) => url === image),
    );
    assert.ok(entry.attachments?.[0]?.imageDataUrl === image);
    assert.ok(entry.attachments?.[1]?.textContent === textContent);
    assert.equal(entry.attachments?.[2]?.contentHash, hash);
    assert.ok(entry.attachments?.[2]?.imageDataUrl === preview);
  }
  assert.ok(
    (await loadConversation(key, 10))[0]?.modelAttachments?.[0]
      ?.imageDataUrl === image,
  );
  const named = messageFileHashes(
    await conversationRepository.loadMessageFiles({
      system: "upstream",
      conversationKey: key,
    }),
  );
  assert.ok(named.includes(hash));
  assert.equal(named.length, 3);
  await updateLatestUserMessage(key, { ...message, text: "edited" });
  await updateLatestCodexUserMessage(codex, { ...message, text: "edited" });
  await assert.rejects(
    appendMessage(key, {
      ...message,
      timestamp: 3,
      screenshotImages: ["data:image/png;base64,**invalid**"],
    }),
  );
  assert.equal((await loadConversation(key, 10)).length, 2);
  db.all("DELETE FROM llm_for_zotero_chat_messages");
  await collectAndDeleteUnreferencedBlobs(0);
  assert.ok(existsSync(path));
  assert.ok(
    (await loadCodexConversation(codex, 10))[0].screenshotImages?.[0] === image,
  );
  assert.ok(
    (await loadCodexConversation(codex, 10))[0].attachments?.[2]
      ?.imageDataUrl === preview,
  );
  db.all("DELETE FROM llm_for_zotero_codex_messages");
  await collectAndDeleteUnreferencedBlobs(0);
  assert.equal(existsSync(path), false);
  const external = join(root, "outside.png");
  await writeFile(external, bytes);
  db.all(
    "INSERT INTO llm_for_zotero_attachment_blobs (hash,path,size_bytes,created_at) VALUES (?,?,?,0)",
    [hash, external, bytes.length],
  );
  await collectAndDeleteUnreferencedBlobs(0);
  assert.ok(existsSync(external));
  await assert.rejects(
    appendMessage(key, message),
    /Lite blob|Lite attachment|outside Lite/,
  );
  assert.equal(scope.Zotero.DB.stats.statements, 0);
});
