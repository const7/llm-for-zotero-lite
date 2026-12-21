/** Chat files travel by SHA-256. Zotero originals are represented by item keys only. */
import { getIOUtils } from "../../utils/geckoFs";
import { yieldWhenBusy } from "../../utils/mainThreadTurns";
import { readStringPref, writePref } from "../../utils/pluginPrefs";
import {
  findAttachmentBlobPath,
  MAX_CHAT_FILE_BYTES,
  persistAttachmentBlob,
} from "../attachmentStorage";
import {
  getSyncSections,
  type NamedSyncFile,
  type SyncSection,
} from "./syncSection";
import {
  readCheckedFileInWorker,
  saveFileInWorker,
  type SyncFileSource,
} from "./syncWorkerClient";
import { sha256Hex } from "./syncPackage";
import { WebDavConflict, type WebDavStore } from "./webdav";
import { withTransferFile } from "./transferFile";
/** Per cycle; a later cycle does the rest (a first sync of a long history). */
const PUBLISH_MAX_ITEMS = 10;
const PUBLISH_MAX_BYTES = 20 * 1024 * 1024;
const FETCH_MAX_DOWNLOADS = 10;
const FETCH_MAX_BYTES = 50 * 1024 * 1024;

const UNUSED_DAYS = 7;
type PictureState = { unused?: Record<string, number> };
/** Read the unused-file grace period from this profile only. */
function readState(): PictureState {
  const raw = readStringPref("syncPictures");
  if (!raw) return {};
  try {
    return JSON.parse(raw) as PictureState;
  } catch {
    return {};
  }
}

function writeState(state: PictureState): void {
  writePref("syncPictures", JSON.stringify(state));
}

function fileSections(): SyncSection[] {
  return getSyncSections().filter((section) => section.fileReferences);
}

/** Every file the sections' last reads name, by hash. */
export function namedChatPictures(): Map<string, NamedSyncFile> {
  const named = new Map<string, NamedSyncFile>();
  for (const section of fileSections()) {
    for (const [hash, file] of section.namedFiles?.() || []) {
      if (!named.has(hash)) named.set(hash, file);
    }
  }
  return named;
}

function inlineInfo(hash: string): { mime: string; size: number } | undefined {
  for (const section of fileSections()) {
    const info = section.inlineFileInfo?.(hash);
    if (info) return info;
  }
  return undefined;
}

/**
 * Where this computer has a picture: its attachment store, or a message
 * that holds it; null when it is not here. Also used for backups.
 */
export async function chatPictureSource(
  hash: string,
): Promise<SyncFileSource | null> {
  const path = await findAttachmentBlobPath(hash);
  if (path) return { path };
  for (const section of fileSections()) {
    const inline = await section.loadInlineFile?.(hash);
    if (inline) return { dataUrl: inline.dataUrl };
  }
  return null;
}

/**
 * Whether this computer has a picture: inside a message of a chat read
 * this cycle (known without reading), or in its attachment store. Never
 * remembered: a chat deleted since takes its pictures with it.
 */
async function isHere(hash: string): Promise<boolean> {
  return Boolean(inlineInfo(hash) || (await findAttachmentBlobPath(hash)));
}

function storeName(hash: string, ext: string): string {
  return `${hash.slice(0, 12)}.${ext}`;
}

/**
 * Puts a picture held inside a message here into the store, where an
 * arriving chat that names it finds it. False when it is not here.
 */
async function storeFromMessage(
  hash: string,
  named: NamedSyncFile | undefined,
): Promise<boolean> {
  if (!inlineInfo(hash)) return false;
  const source = await chatPictureSource(hash);
  if (!source) return false;
  const ext = extensionFor(mimeFor(hash, named));

  const bytes = await sourceBytes(source, hash);
  await persistAttachmentBlob(storeName(hash, ext), bytes);
  return true;
}
/** A picture's size here, or null when it cannot be seen. */
async function sizeHere(hash: string): Promise<number | null> {
  const inline = inlineInfo(hash);
  if (inline) return inline.size;
  const path = await findAttachmentBlobPath(hash);
  if (!path) return null;
  try {
    const info = await getIOUtils()?.stat?.(path);
    return typeof info?.size === "number" ? info.size : null;
  } catch {
    return null;
  }
}

function extensionFor(mime: string): string {
  const sub = mime.split("/")[1] || "bin";
  return sub === "jpeg" ? "jpg" : sub.replace(/[^a-z0-9]/gi, "") || "bin";
}

function mimeFor(hash: string, named: NamedSyncFile | undefined): string {
  return (
    named?.mime ||
    inlineInfo(hash)?.mime ||
    "application/octet-stream"
  ).toLowerCase();
}

/** Start fresh after switching accounts. Never apply the old account's cleanup timers. */
export function forgetChatPictures(): void {
  writePref("syncPictures", "");
}

/** Check both inline and file sources on the worker before uploading. */
async function sourceBytes(
  source: SyncFileSource,
  hash: string,
): Promise<Uint8Array> {
  const bytes =
    "path" in source
      ? await readCheckedFileInWorker(source.path, hash)
      : await withTransferFile(async (path) => {
          if (!(await saveFileInWorker(source, hash, path))) return null;
          return readCheckedFileInWorker(path, hash);
        });
  if (!bytes)
    throw new Error("A local chat attachment is missing or has changed.");
  return bytes;
}

/** Read a named file and verify its digest before importing anything locally. */
async function checkedDownload(
  store: WebDavStore,
  hash: string,
  etag: string,
): Promise<Uint8Array> {
  const bytes = await store.get("blobs", hash, etag);
  if (bytes.length > MAX_CHAT_FILE_BYTES || (await sha256Hex(bytes)) !== hash)
    throw new Error(
      "A WebDAV chat attachment failed its size or SHA-256 check.",
    );
  return bytes;
}

/** Fetch missing files before applying the upstream chat merge. Missing peers retry next cycle. */
export async function fetchChatPictures(
  local: ReadonlyMap<string, NamedSyncFile>,
  incoming: ReadonlyMap<string, NamedSyncFile>,
  store: WebDavStore,
): Promise<{ arrived: number; more: boolean }> {
  const wanted = new Map([...local, ...incoming]);
  let index;
  let arrived = 0;
  let bytesRead = 0;
  for (const [hash, named] of wanted) {
    await yieldWhenBusy();
    if (!/^[a-f0-9]{64}$/.test(hash))
      throw new Error("Invalid chat attachment hash.");
    if (incoming.has(hash)) {
      if (
        (await findAttachmentBlobPath(hash)) ||
        (await storeFromMessage(hash, named))
      )
        continue;
    } else if (await isHere(hash)) continue;
    index ??= await store.list("blobs");
    const file = index.get(hash);
    if (!file) continue;
    if (file.size > MAX_CHAT_FILE_BYTES)
      throw new Error("A WebDAV attachment exceeds the chat size limit.");
    if (arrived >= FETCH_MAX_DOWNLOADS || bytesRead >= FETCH_MAX_BYTES)
      return { arrived, more: true };
    const bytes = await checkedDownload(store, hash, file.etag);
    store.assertActive();
    await persistAttachmentBlob(
      storeName(hash, extensionFor(mimeFor(hash, named))),
      bytes,
    );
    bytesRead += bytes.length;
    arrived++;
  }
  return { arrived, more: false };
}

type SettleInput = {
  store: WebDavStore;
  named: ReadonlyMap<string, NamedSyncFile>;
  allRead: boolean;
  namedElsewhere: (hashes: string[]) => Promise<Set<string>>;
};

/**
 * Create missing blobs once, and retain unreferenced files for seven days.
 * Incomplete catalogs and unreadable peer archives must not cause deletions.
 */
export async function settleChatPictures({
  store,
  named,
  allRead,
  namedElsewhere,
}: SettleInput): Promise<{ more: boolean }> {
  const index = await store.list("blobs");
  let made = 0;
  let madeBytes = 0;
  let more = false;
  for (const hash of named.keys()) {
    if (index.has(hash)) continue;
    await yieldWhenBusy();
    const size = await sizeHere(hash);
    if (size === null) continue;
    if (size > MAX_CHAT_FILE_BYTES)
      throw new Error("A chat attachment exceeds the sync size limit.");
    if (
      made &&
      (made >= PUBLISH_MAX_ITEMS || madeBytes + size > PUBLISH_MAX_BYTES)
    ) {
      more = true;
      break;
    }
    const source = await chatPictureSource(hash);
    if (!source) continue;
    const bytes = await sourceBytes(source, hash);
    try {
      await store.put("blobs", hash, bytes, null);
    } catch (error) {
      if (!(error instanceof WebDavConflict)) throw error;
      await checkedDownload(store, hash, "");
    }
    made++;
    madeBytes += size;
  }
  if (allRead) {
    const now = Date.now();
    const previous = readState().unused || {};
    const unused: Record<string, number> = {};
    const due: string[] = [];
    for (const hash of index.keys()) {
      if (!/^[a-f0-9]{64}$/.test(hash) || named.has(hash)) continue;
      const since = previous[hash] ?? now;
      unused[hash] = since;
      if (now - since >= UNUSED_DAYS * 86400000) due.push(hash);
    }
    if (due.length) {
      const elsewhere = await namedElsewhere(due);
      for (const hash of due) {
        if (elsewhere.has(hash)) continue;
        await store.remove("blobs", hash, index.get(hash)!.etag);
        delete unused[hash];
      }
    }
    if (JSON.stringify(unused) !== JSON.stringify(previous))
      writeState({ unused });
  }
  return { more };
}
