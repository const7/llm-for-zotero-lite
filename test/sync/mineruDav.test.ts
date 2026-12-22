import assert from "node:assert/strict";
import {
  findMineruDavPackages,
  mineruDavArchiveName,
  openMineruDav,
  putMineruDavPackage,
  removeMineruDavPackage,
} from "../../src/services/mineru/mineruWebDav";
import { authorizeWebDav } from "../../src/services/sync/webdav";
import { DavServer, testEtag } from "./harness/davServer";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { configureRetrievalCandidateInvalidator } from "../../src/services/retrieval/cacheInvalidation";
import {
  cleanSyncedMineruPackages,
  cleanupMineruArtifactsForRemovedAttachment,
  ensureMineruRuntimeCacheForAttachment,
  publishMineruCachePackageForAttachment,
  publishExistingMineruCaches,
  repairMineruCaches,
  hasSyncedMineruPackageForAttachment,
} from "../../src/services/mineru/sync";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const prefix = "extensions.zotero.llmforzoterolite.";
const pdfMd5 = "a".repeat(32);
const firstHash = "fnv1a32-00000001";
const secondHash = "fnv1a32-00000002";

/** Supply a PDF-shaped item with a stable library and attachment key. */
function source(libraryID: number, key: string): Zotero.Item {
  return {
    libraryID,
    key,
    attachmentLinkMode: 0,
    deleted: false,
    isAttachment: () => true,
  } as Zotero.Item;
}

/** Construct a tiny package fixture with the production metadata shape. */
function packageBytes(
  item: Zotero.Item,
  hash: string,
  md5 = pdfMd5,
): Uint8Array {
  return encoder.encode(
    JSON.stringify({
      kind: "llm-for-zotero/mineru-cache",
      version: 1,
      createdAt: "2026-01-01T00:00:00Z",
      addonName: "Lite",
      addonVersion: "3",
      sourceLibrary: item.libraryID === 1 ? "u:7" : "g:55",
      sourceAttachmentKey: item.key,
      sourcePdfMd5: md5,
      cacheContentHash: hash,
    }),
  );
}

/** Decode only the fixture metadata required by the transfer helper. */
function parse(bytes: Uint8Array) {
  return JSON.parse(decoder.decode(bytes));
}

describe("MinerU private WebDAV transfer", function () {
  let originalZotero: unknown;
  let originalToolkit: unknown;
  let originalFetch: unknown;
  let originalParser: unknown;
  let originalIOUtils: unknown;
  let server: DavServer;
  let prefs: Map<string, unknown>;
  let cacheRoot: string;
  let disposeInvalidator: () => void;

  beforeEach(async function () {
    originalZotero = (globalThis as any).Zotero;
    originalToolkit = (globalThis as any).ztoolkit;
    originalFetch = globalThis.fetch;
    originalParser = globalThis.DOMParser;
    originalIOUtils = (globalThis as any).IOUtils;
    prefs = new Map();
    (globalThis as any).Zotero = {
      Prefs: {
        get: (key: string) => prefs.get(key),
        set: (key: string, value: unknown) => prefs.set(key, value),
        clear: (key: string) => prefs.delete(key),
      },
      Users: { getCurrentUserID: () => 7, getLocalUserKey: () => "local7" },
      Libraries: { userLibraryID: 1 },
      Groups: { getGroupIDFromLibraryID: () => 55 },
    };
    (globalThis as any).ztoolkit = {
      getGlobal: (name: string) => (globalThis as any)[name],
    };
    server = new DavServer();
    server.install();
    cacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lite-mineru-dav-"));
    disposeInvalidator = configureRetrievalCandidateInvalidator(() => {});
    (globalThis as any).Zotero.DataDirectory = { dir: cacheRoot };
    (globalThis as any).IOUtils = {
      exists: async (file: string) => fs.existsSync(file),
      read: async (file: string) => new Uint8Array(fs.readFileSync(file)),
      write: async (file: string, bytes: Uint8Array) => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, bytes);
      },
      makeDirectory: async (dir: string) => {
        fs.mkdirSync(dir, { recursive: true });
      },
      remove: async (file: string) => {
        fs.rmSync(file, { recursive: true, force: true });
      },
      getChildren: async (dir: string) =>
        fs.readdirSync(dir).map((entry) => path.join(dir, entry)),
    };
    await authorizeWebDav();
    prefs.set(prefix + "syncEnabled", true);
    prefs.set(prefix + "mineruSyncEnabled", true);
  });

  afterEach(function () {
    (globalThis as any).Zotero = originalZotero;
    (globalThis as any).ztoolkit = originalToolkit;
    globalThis.fetch = originalFetch as typeof fetch;
    globalThis.DOMParser = originalParser as typeof DOMParser;
    (globalThis as any).IOUtils = originalIOUtils;
    disposeInvalidator();
    fs.rmSync(cacheRoot, { recursive: true, force: true });
  });

  it("publishes and downloads the same bytes through the private folder", async function () {
    const item = source(1, "ABCD1234");
    const store = await openMineruDav();
    const bytes = packageBytes(item, firstHash);
    assert.equal(
      await putMineruDavPackage(
        store,
        item,
        bytes,
        firstHash,
        parse,
        (value, hash) => parse(value).cacheContentHash === hash,
      ),
      "published",
    );
    const [remoteName] = (await store.list("mineru")).keys();
    assert.deepEqual(await findMineruDavPackages(store, item, parse), [
      {
        name: remoteName,
        etag: server.files.get("user-7/mineru/" + remoteName)!.etag,
        bytes,
        metadata: parse(bytes),
      },
    ]);
    assert.equal(
      await putMineruDavPackage(
        store,
        item,
        bytes,
        firstHash,
        parse,
        (value, hash) => parse(value).cacheContentHash === hash,
      ),
      "up_to_date",
    );
  });

  it("rejects a replaced PDF and inconsistent name metadata", async function () {
    const item = source(1, "ABCD1234");
    const store = await openMineruDav();
    const bytes = packageBytes(item, firstHash);
    const name = await mineruDavArchiveName(item, bytes, parse(bytes));
    const version = { bytes, etag: testEtag(bytes) };
    server.files.set("user-7/mineru/" + name, version);
    assert.deepEqual(
      await findMineruDavPackages(store, item, parse, "b".repeat(32)),
      [],
    );
    server.files.set(
      "user-7/mineru/" + name.replace(firstHash, secondHash),
      version,
    );
    assert.equal(
      (await findMineruDavPackages(store, item, parse, pdfMd5)).length,
      1,
    );
  });

  it("lists one directory per batch and avoids reading unrelated PDFs", async function () {
    let hashReads = 0;
    const items = Array.from({ length: 100 }, (_, index) => {
      const item = Object.assign(source(1, String(index).padStart(8, "A")), {
        id: index + 1,
        parentID: false,
        attachmentContentType: "application/pdf",
        attachmentFilename: "article.pdf",
      });
      Object.defineProperty(item, "attachmentHash", {
        /** Count reads of the original PDF, including unintended library-wide hashing. */
        get() {
          hashReads++;
          return Promise.resolve(pdfMd5);
        },
      });
      return item;
    });
    (globalThis as any).Zotero.Items = {
      get: (id: number) => items[id - 1],
      getAll: async () => items,
    };
    const cacheDir = path.join(cacheRoot, "llm-for-zotero-mineru", "1");
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(path.join(cacheDir, "full.md"), "# First");
    const result = await publishExistingMineruCaches({
      batchSize: 100,
      yieldMs: 0,
    });
    assert.equal(result.published, 1);
    assert.equal(result.skipped, 99);
    assert.equal(hashReads, 1);
    /** Count both the existence check and the actual directory listing. */
    function propfinds() {
      return server.requests.filter(
        (request) =>
          request.startsWith("PROPFIND ") && request.endsWith("/mineru/"),
      ).length;
    }
    assert.equal(propfinds(), 2);
    const matches = await Promise.all(
      items.map((item) =>
        hasSyncedMineruPackageForAttachment(item, {
          validateSyncedPackage: false,
        }),
      ),
    );
    assert.equal(matches.filter(Boolean).length, 1);
    assert.equal(propfinds(), 4);
    fs.rmSync(cacheDir, { recursive: true });
    const repaired = await repairMineruCaches({ batchSize: 100, yieldMs: 0 });
    assert.equal(repaired.restored, 1);
    assert.equal(propfinds(), 6);
    assert.equal(hashReads, 2);
    (globalThis as any).Zotero.Items.getAll = async () => {
      throw new Error("incomplete library");
    };
    const partial = await repairMineruCaches();
    assert.equal(partial.removedOrphanCaches, 0);
    assert.ok(fs.existsSync(path.join(cacheDir, "full.md")));
  });

  it("keeps the prior package when an upload fails and finds a group copy by fingerprint", async function () {
    const item = source(1, "ABCD1234");
    const store = await openMineruDav();
    const first = packageBytes(item, firstHash);
    await putMineruDavPackage(store, item, first, firstHash, parse, () => true);
    const [remoteName] = (await store.list("mineru")).keys();
    server.failMethod = "PUT";
    server.failNext = 503;
    await assert.rejects(
      putMineruDavPackage(
        store,
        item,
        packageBytes(item, secondHash),
        secondHash,
        parse,
        () => false,
      ),
      /WebDAV PUT failed/,
    );
    assert.deepEqual(
      server.files.get("user-7/mineru/" + remoteName)!.bytes,
      first,
    );
    const copy = source(2, "WXYZ5678");
    const unrelated = source(2, "ZZZZ9999");
    for (let index = 0; index < 12; index++) {
      const other = packageBytes(
        unrelated,
        firstHash,
        String(index).padStart(32, "0"),
      );
      const name = await mineruDavArchiveName(unrelated, other, parse(other));
      server.files.set("user-7/mineru/" + name, {
        bytes: other,
        etag: testEtag(other),
      });
    }
    const beforeReads = server.requests.filter((request) =>
      request.startsWith("GET "),
    ).length;
    const matches = await findMineruDavPackages(store, copy, parse, pdfMd5);
    assert.equal(matches.length, 1);
    assert.equal(matches[0].metadata.sourceAttachmentKey, item.key);
    assert.equal(
      server.requests.filter((request) => request.startsWith("GET ")).length -
        beforeReads,
      1,
    );
  });

  it("stops when disabled and removes only a selected Lite package", async function () {
    const item = source(1, "ABCD1234");
    const store = await openMineruDav();
    await putMineruDavPackage(
      store,
      item,
      packageBytes(item, firstHash),
      firstHash,
      parse,
      () => true,
    );
    const file = [...(await store.list("mineru")).values()][0];
    await removeMineruDavPackage(store, file.name, file.etag);
    assert.equal(server.files.size, 0);
    prefs.set(prefix + "mineruSyncEnabled", false);
    await assert.rejects(openMineruDav(), /choice is off|sync is off/i);
  });

  it("publishes, restores and cleans a real cache without using Zotero writes", async function () {
    const item = Object.assign(source(1, "ABCD1234"), {
      id: 11,
      parentID: false,
      attachmentContentType: "application/pdf",
      attachmentFilename: "article.pdf",
      attachmentHash: Promise.resolve(pdfMd5),
      saveTx: () => {
        throw new Error("Zotero main database write");
      },
    });
    (globalThis as any).Zotero.Items = {
      get: (id: number) => (id === 11 ? item : null),
    };
    (globalThis as any).Zotero.Attachments = {
      importFromFile: () => {
        throw new Error("Zotero attachment write");
      },
    };
    const cacheDir = path.join(cacheRoot, "llm-for-zotero-mineru", "11");
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(path.join(cacheDir, "full.md"), "# Original\n");
    const published = await publishMineruCachePackageForAttachment(11);
    assert.equal(published.status, "published", JSON.stringify(published));
    assert.equal(server.files.size, 1);
    fs.rmSync(cacheDir, { recursive: true, force: true });
    const restored = await ensureMineruRuntimeCacheForAttachment(item);
    assert.equal(restored.status, "restored", restored.reason);
    assert.equal(
      fs.readFileSync(path.join(cacheDir, "full.md"), "utf8"),
      "# Original",
    );
    const cleanup = await cleanSyncedMineruPackages();
    assert.equal(cleanup.deleted, 1);
    assert.equal(server.files.size, 0);
  });

  it("publishes a parentless group PDF and reports a disabled choice", async function () {
    const item = Object.assign(source(2, "WXYZ5678"), {
      id: 22,
      parentID: false,
      attachmentContentType: "application/pdf",
      attachmentFilename: "group.pdf",
      attachmentHash: Promise.resolve(pdfMd5),
      saveTx: () => {
        throw new Error("Zotero main database write");
      },
    });
    (globalThis as any).Zotero.Items = {
      get: (id: number) => (id === 22 ? item : null),
    };
    const cacheDir = path.join(cacheRoot, "llm-for-zotero-mineru", "22");
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(path.join(cacheDir, "full.md"), "# Group");
    const published = await publishMineruCachePackageForAttachment(22);
    assert.equal(published.status, "published", JSON.stringify(published));
    assert.match([...server.files.keys()][0], /cache-g-55-WXYZ5678-/);
    const requestCount = server.requests.length;
    prefs.set(prefix + "mineruSyncEnabled", false);
    assert.equal(
      (await publishMineruCachePackageForAttachment(22)).status,
      "disabled",
    );
    assert.equal(server.requests.length, requestCount);
  });

  it("cleans an erased PDF using the saved stable identity", async function () {
    const item = Object.assign(source(1, "ABCD1234"), {
      id: 33,
      parentID: false,
      attachmentContentType: "application/pdf",
      attachmentFilename: "erased.pdf",
      attachmentHash: Promise.resolve(pdfMd5),
    });
    let present = true;
    (globalThis as any).Zotero.Items = { get: () => (present ? item : null) };
    const cacheDir = path.join(cacheRoot, "llm-for-zotero-mineru", "33");
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(path.join(cacheDir, "full.md"), "# Erased");
    assert.equal(
      (await publishMineruCachePackageForAttachment(33)).status,
      "published",
    );
    present = false;
    const result = await cleanupMineruArtifactsForRemovedAttachment(33);
    assert.equal(result.removedSyncPackages, 1);
    assert.equal(result.failed, 0);
    assert.equal(server.files.size, 0);
  });

  it("retains concurrent versions and rejects corrupted archive bytes", async function () {
    const item = source(1, "ABCD1234");
    const store = await openMineruDav();
    const first = packageBytes(item, firstHash);
    server.interruptAfterPut = true;
    assert.equal(
      await putMineruDavPackage(
        store,
        item,
        first,
        firstHash,
        parse,
        () => true,
      ),
      "up_to_date",
    );
    const second = packageBytes(item, secondHash);
    assert.equal(
      await putMineruDavPackage(
        store,
        item,
        second,
        secondHash,
        parse,
        () => true,
      ),
      "published",
    );
    assert.equal(server.files.size, 2);
    const [firstName] = server.files.keys();
    const corrupted = encoder.encode("corrupted");
    server.files.set(firstName, {
      bytes: corrupted,
      etag: testEtag(corrupted),
    });
    const matches = await findMineruDavPackages(store, item, parse);
    assert.equal(matches.length, 1);
    assert.equal(matches[0].metadata.cacheContentHash, secondHash);
  });
});
