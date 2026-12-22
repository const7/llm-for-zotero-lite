/** The message storage boundary. The UI and sync still use their usual data URLs. */
import { appLogger } from "../core/logging";
import { normalizeGeneratedChatImages } from "../shared/generatedImages";
import {
  normalizeZoteroAttachment,
  resolveZoteroAttachmentPath,
} from "./zoteroAttachment";
import { decodeMediaPath, encodeMediaPath } from "./attachmentRecords";
import type {
  ChatAttachment as StoredChatAttachment,
  GeneratedChatImage,
} from "../shared/types";
import {
  computeSHA256Hex,
  findAttachmentBlobPath,
  persistAttachmentBlob,
  readAttachmentBytes,
} from "./attachmentRefStore";

type FileRef = { hash: string; mimeType: string };
type SavedFile = FileRef & { storedPath: string; sizeBytes: number };
type StoredFile = StoredChatAttachment & {
  imageBlobHash?: string;
  imageBlobMimeType?: string;
  textBlobHash?: string;
};
type MediaInput = {
  screenshotImages?: string[];
  attachments?: StoredChatAttachment[];
  modelAttachments?: StoredChatAttachment[];
  generatedImages?: GeneratedChatImage[];
};
type NormalizeAttachments = (
  input?: StoredChatAttachment[],
) => StoredChatAttachment[];
export type StoredMediaColumns = {
  screenshots: string | null;
  attachments: string | null;
  modelAttachments: string | null;
  generated: string | null;
};

const MIME = /^[\w.+-]+\/[\w.+-]+$/;
const HASH = /^[a-f0-9]{64}$/;
const TEXT_LIMIT = 64 * 1024;

/** Decode binary data using the native typed array API or older Gecko's atob. */
function decodeBase64(value: string): Uint8Array {
  const codec = Uint8Array as typeof Uint8Array & {
    fromBase64?: (value: string) => Uint8Array;
  };
  if (codec.fromBase64) return codec.fromBase64(value);
  const binary = globalThis.atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Encode one displayed attachment without expanding a whole file onto the stack. */
function encodeBase64(bytes: Uint8Array): string {
  const codec = bytes as Uint8Array & { toBase64?: () => string };
  if (codec.toBase64) return codec.toBase64();
  let result = "";
  // Full chunks end on three-byte boundaries
  for (let i = 0; i < bytes.length; i += 12288) {
    result += globalThis.btoa(
      String.fromCharCode(...bytes.subarray(i, i + 12288)),
    );
  }
  return result;
}

/**
 * Save an inline image or other base64 attachment under its content hash.
 * Reject malformed bytes before committing a message that would lose them.
 */
export async function saveDataUrl(value: string): Promise<SavedFile> {
  const comma = value.indexOf(",");
  const header = comma > 0 ? value.slice(0, comma) : "";
  const match = /^data:([\w.+-]+\/[\w.+-]+)(?:;[^,;]*)*;base64$/i.exec(header);
  if (!match) throw new Error("Unsupported inline attachment encoding");
  const mimeType = match[1];
  const extension =
    mimeType
      .split("/")[1]
      .replace(/[^a-z0-9]/gi, "")
      .slice(0, 12) || "bin";
  const bytes = decodeBase64(value.slice(comma + 1));
  const file = await persistAttachmentBlob("image." + extension, bytes);
  return {
    hash: file.contentHash,
    mimeType,
    storedPath: file.storedPath,
    sizeBytes: file.sizeBytes,
  };
}

/** Resolve a local file only through the private blob catalog. */
async function readBlob(hash: string): Promise<Uint8Array> {
  if (!HASH.test(hash)) throw new Error("Invalid attachment hash");
  const path = await findAttachmentBlobPath(hash);
  if (!path) {
    throw new Error("Missing managed attachment file");
  }
  const bytes = await readAttachmentBytes(path);
  if ((await computeSHA256Hex(bytes)) !== hash)
    throw new Error("Lite 附件内容已变更，请从备份恢复原文件");
  return bytes;
}

/** Expand one validated reference only when the caller needs its bytes. */
export async function readDataUrl(ref: FileRef): Promise<string> {
  if (!MIME.test(ref.mimeType)) throw new Error("Invalid attachment MIME type");
  return (
    "data:" + ref.mimeType + ";base64," + encodeBase64(await readBlob(ref.hash))
  );
}

/**
 * Store files before the message transaction. Keep only references in the four
 * JSON columns and preserve the distinction between missing and empty model input.
 * A repeated image in several fields is decoded and hashed once per message.
 */
export async function storeMessageMedia(
  message: MediaInput,
  normalize?: NormalizeAttachments,
): Promise<StoredMediaColumns> {
  const images = new Map<string, SavedFile>();
  /** Share an upload across the screenshot and attachment fields. */
  async function save(value: string): Promise<SavedFile> {
    const file = images.get(value) ?? (await saveDataUrl(value));
    images.set(value, file);
    return file;
  }
  /** Store original files and any large extracted text without changing the UI object. */
  async function files(
    entries: StoredChatAttachment[] | undefined,
    explicit = false,
  ): Promise<string | null> {
    const valid = normalize
      ? normalize(entries)
      : entries?.filter((entry) => entry?.id?.trim()) || [];
    const stored: StoredFile[] = [];
    for (const entry of valid) {
      const ref = normalizeZoteroAttachment(entry.zoteroAttachment);
      if (ref) {
        const { id, name, sizeBytes, mimeType, category } = entry;
        stored.push({
          id,
          name,
          sizeBytes,
          mimeType,
          category,
          zoteroAttachment: ref,
        });
        continue;
      }
      const file: StoredFile = { ...entry };
      if (file.imageDataUrl && /^data:/i.test(file.imageDataUrl)) {
        const image = await save(file.imageDataUrl);
        // The preview can differ from the attached original
        if (
          file.category !== "image" ||
          ((file.contentHash || file.storedPath) &&
            file.contentHash !== image.hash)
        ) {
          file.imageBlobHash = image.hash;
          file.imageBlobMimeType = image.mimeType;
        } else {
          file.storedPath = image.storedPath;
          file.contentHash = image.hash;
          file.mimeType = image.mimeType;
          file.sizeBytes = image.sizeBytes;
        }
        delete file.imageDataUrl;
      }
      if (file.textContent && file.textContent.length >= TEXT_LIMIT / 4) {
        const bytes = new TextEncoder().encode(file.textContent);
        if (bytes.length >= TEXT_LIMIT) {
          file.textBlobHash = (
            await persistAttachmentBlob("text.txt", bytes)
          ).contentHash;
          delete file.textContent;
        }
      }
      if (file.storedPath)
        file.storedPath = encodeMediaPath(file.storedPath, file.contentHash);
      stored.push(file);
    }
    return explicit || stored.length ? JSON.stringify(stored) : null;
  }
  const screenshots: (FileRef | string)[] = [];
  for (const value of message.screenshotImages || []) {
    if (typeof value !== "string" || !value.trim()) continue;
    if (!/^data:/i.test(value)) {
      screenshots.push(value);
      continue;
    }
    const { hash, mimeType } = await save(value);
    screenshots.push({ hash, mimeType });
  }
  const generated = normalizeGeneratedChatImages(message.generatedImages);
  for (const image of generated) {
    if (image.src && /^data:/i.test(image.src)) {
      const file = await save(image.src);
      image.path = file.storedPath;
      image.contentHash = file.hash;
      image.mimeType = file.mimeType;
      image.sizeBytes = file.sizeBytes;
      delete image.src;
    }
    if (image.path) {
      image.path = encodeMediaPath(image.path, image.contentHash);
      if (image.contentHash && image.src?.startsWith("file:")) delete image.src;
    }
  }
  return {
    screenshots: screenshots.length ? JSON.stringify(screenshots) : null,
    attachments: await files(message.attachments),
    modelAttachments:
      normalize &&
      Object.prototype.hasOwnProperty.call(message, "modelAttachments")
        ? await files(message.modelAttachments, true)
        : null,
    generated: generated.length ? JSON.stringify(generated) : null,
  };
}

/** Read one message, reusing decoded files in its screenshot and model fields. */
export function messageMediaReader() {
  const cache = new Map<string, string>();
  /** Preserve a missing image as a sync reference without hiding the chat text. */
  async function image(ref: FileRef): Promise<string> {
    const key = `blob:${ref.hash}:${ref.mimeType}`;
    try {
      const value = cache.get(key) ?? (await readDataUrl(ref));
      cache.set(key, value);
      return value;
    } catch (error) {
      appLogger.warn("Lite: cannot load an image attachment", error);
      return key;
    }
  }
  /** Read Lite references and legacy or remote string entries in order. */
  async function screenshots(json: unknown): Promise<string[] | undefined> {
    if (typeof json !== "string" || !json) return;
    let entries: unknown;
    try {
      entries = JSON.parse(json);
    } catch {
      return;
    }
    if (!Array.isArray(entries)) return;
    const result: string[] = [];
    for (const ref of entries) {
      if (typeof ref === "string" && ref.trim()) result.push(ref);
      else if (ref && HASH.test(ref.hash) && MIME.test(ref.mimeType))
        result.push(await image(ref));
    }
    return result.length ? result : undefined;
  }
  /** Rebase generated files onto the current data directory before rendering. */
  function generated(json: unknown): GeneratedChatImage[] | undefined {
    if (typeof json !== "string" || !json) return;
    try {
      const items = normalizeGeneratedChatImages(JSON.parse(json));
      for (const item of items) {
        if (item.path) item.path = decodeMediaPath(item.path, item.contentHash);
      }
      return items.length ? items : undefined;
    } catch (error) {
      appLogger.warn("Lite: cannot read generated image metadata", error);
      return;
    }
  }
  /** Reopen referenced files, keeping messages visible when an original is offline. */
  async function attachments(
    entries: StoredFile[] | undefined,
  ): Promise<StoredChatAttachment[] | undefined> {
    for (const file of entries || []) {
      if (file.zoteroAttachment != null) {
        delete file.storedPath;
        delete file.contentHash;
        delete file.imageDataUrl;
        delete file.textContent;
        try {
          file.storedPath = await resolveZoteroAttachmentPath(
            file.zoteroAttachment,
          );
        } catch (error) {
          // Sending retries the lookup and reports the cause to the user
          appLogger.warn(
            "Lite: cannot locate the original Zotero attachment",
            error,
          );
        }
        continue;
      }
      if (file.storedPath) {
        try {
          file.storedPath = decodeMediaPath(file.storedPath, file.contentHash);
        } catch (error) {
          appLogger.warn("Lite: invalid attachment path", error);
          delete file.storedPath;
        }
      }
      if (file.imageBlobHash && file.imageBlobMimeType) {
        file.imageDataUrl = await image({
          hash: file.imageBlobHash,
          mimeType: file.imageBlobMimeType,
        });
        delete file.imageBlobHash;
        delete file.imageBlobMimeType;
      } else if (
        file.category === "image" &&
        !file.imageDataUrl &&
        file.contentHash &&
        MIME.test(file.mimeType)
      ) {
        file.imageDataUrl = await image({
          hash: file.contentHash,
          mimeType: file.mimeType,
        });
      }
      if (file.textBlobHash) {
        try {
          file.textContent = new TextDecoder("utf-8", {
            ignoreBOM: true,
          }).decode(await readBlob(file.textBlobHash));
          delete file.textBlobHash;
        } catch (error) {
          appLogger.warn("Lite: cannot load attachment text", error);
        }
      }
    }
    return entries;
  }
  return { screenshots, attachments, generated };
}
