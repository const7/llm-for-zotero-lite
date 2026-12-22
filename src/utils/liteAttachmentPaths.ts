import { isAbsoluteLocalPath, joinLocalPath } from "./localPath";
import { privateStoragePath } from "./privateStoragePath";

const LITE_DIR = "llm-for-zotero-lite";
const HASH = /^[a-f0-9]{64}$/;

/** Validate one blob path and return its stable Lite-relative spelling. */
export function toRelativeAttachmentPath(
  path: string,
  expectedHash?: string,
): string {
  if (typeof path !== "string" || !path || path !== path.trim()) {
    throw new Error("Invalid Lite attachment path");
  }
  const normalized = path.replace(/\\/g, "/");
  const segments = normalized.split("/");
  if (
    segments.some(
      (segment, index) =>
        (index > 0 &&
          !segment &&
          !(index === 1 && normalized.startsWith("//"))) ||
        segment === "." ||
        segment === ".." ||
        /[\x00-\x1f\x7f]/.test(segment),
    )
  ) {
    throw new Error("Unsafe Lite attachment path");
  }
  let relative: string[];
  if (isAbsoluteLocalPath(path)) {
    const liteIndex = segments.findLastIndex(
      (part) => part.toLowerCase() === LITE_DIR,
    );
    if (liteIndex < 1 || liteIndex !== segments.length - 5) {
      throw new Error("Attachment is outside Lite blob storage");
    }
    relative = segments.slice(liteIndex + 1);
  } else {
    relative = segments;
  }
  const [attachments, blobs, hash, file] = relative;
  if (
    relative.length !== 4 ||
    attachments !== "attachments" ||
    blobs !== "blobs" ||
    !HASH.test(hash) ||
    !file ||
    file === "." ||
    file === ".." ||
    /[\\/:<>"|?*]/.test(file) ||
    /[. ]$/.test(file) ||
    /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(file) ||
    (expectedHash !== undefined && expectedHash.toLowerCase() !== hash)
  ) {
    throw new Error("Invalid Lite blob path or hash");
  }
  return relative.join("/");
}

/** Resolve a private blob reference only under this library's Lite root. */
export function resolveAttachmentPath(
  path: string,
  expectedHash?: string,
): string {
  const relative = toRelativeAttachmentPath(path, expectedHash);
  const root = privateStoragePath();
  const segments = relative.split("/");
  const pathToFile = (
    globalThis as typeof globalThis & {
      Zotero?: {
        File?: {
          pathToFile?: (path: string) => {
            exists: () => boolean;
            isSymlink: () => boolean;
          };
        };
      };
    }
  ).Zotero?.File?.pathToFile;
  if (pathToFile) {
    for (let count = 0; count <= segments.length; count++) {
      const candidate = joinLocalPath(root, ...segments.slice(0, count));
      const file = pathToFile(candidate);
      if (file.exists() && file.isSymlink()) {
        throw new Error("Linked Lite attachment path is unsupported");
      }
    }
  }
  return joinLocalPath(root, ...segments);
}
