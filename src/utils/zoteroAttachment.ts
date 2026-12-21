import type { ZoteroAttachmentRef, PaperContextRef } from "../shared/types";

const ITEM_KEY = /^[A-Z0-9]{8}$/;
const HASH = /^[a-f0-9]{64}$/;
const LIBRARY = /^(?:u:[1-9][0-9]*|local:[A-Za-z0-9]+|g:[1-9][0-9]*)$/;

/** Validate a stable Zotero attachment identity without accepting a stored path. */
export function normalizeZoteroAttachment(
  value: unknown,
): ZoteroAttachmentRef | undefined {
  if (value === null || value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid Zotero attachment reference");
  const ref = value as Record<string, unknown>;
  if (
    Object.keys(ref).some(
      (key) => !["library", "key", "sha256"].includes(key),
    ) ||
    typeof ref.library !== "string" ||
    !LIBRARY.test(ref.library) ||
    typeof ref.key !== "string" ||
    !ITEM_KEY.test(ref.key) ||
    (ref.sha256 !== undefined &&
      (typeof ref.sha256 !== "string" || !HASH.test(ref.sha256)))
  )
    throw new Error("Invalid Zotero attachment library, key or SHA-256");
  return {
    library: ref.library,
    key: ref.key,
    ...(ref.sha256 ? { sha256: ref.sha256 as string } : {}),
  };
}

/** Identify the active user library with account or local identity. */
function userLibraryRef(): string {
  const userID = Zotero.Users.getCurrentUserID();
  if (Number.isSafeInteger(userID) && userID > 0) return `u:${userID}`;
  const localKey = Zotero.Users.getLocalUserKey();
  if (typeof localKey !== "string" || !/^[A-Za-z0-9]+$/.test(localKey)) {
    throw new Error("Zotero local user key is unavailable");
  }
  return `local:${localKey}`;
}

/** Map a numeric library to an identity independent of this profile's library ID. */
function libraryRef(libraryID: number): string {
  if (libraryID === Zotero.Libraries.userLibraryID) return userLibraryRef();
  const groupID = Zotero.Groups.getGroupIDFromLibraryID(libraryID);
  if (!Number.isSafeInteger(groupID) || groupID <= 0) {
    throw new Error("Zotero attachment belongs to an unknown library");
  }
  return `g:${groupID}`;
}

/** Check that the item still points to a readable file attachment. */
function checkAttachment(item: Zotero.Item): void {
  if (!item.isAttachment() || item.deleted)
    throw new Error("Zotero 附件已删除或不再是附件，请重新选择原文件");
  if (![0, 1, 2].includes(item.attachmentLinkMode)) {
    throw new Error("Zotero 网页链接没有本地文件，请选择有文件的附件");
  }
}

/** Capture a Zotero item key and stable library identity for future resolution. */
export function zoteroAttachmentForItem(
  item: Zotero.Item,
  sha256?: string,
): ZoteroAttachmentRef {
  checkAttachment(item);
  return zoteroAttachmentIdentity(item, sha256);
}

/** Identify a source by library and key, including a deleted item during cache cleanup. */
export function zoteroAttachmentIdentity(
  item: Pick<Zotero.Item, "libraryID" | "key">,
  sha256?: string,
): ZoteroAttachmentRef {
  return normalizeZoteroAttachment({
    library: libraryRef(item.libraryID),
    key: item.key,
    ...(sha256 ? { sha256 } : {}),
  })!;
}

/** Resolve the matching library in the current profile without searching other libraries. */
function libraryIDFor(ref: ZoteroAttachmentRef): number {
  if (ref.library.startsWith("g:")) {
    const groupID = Number(ref.library.slice(2));
    const libraryID = Zotero.Groups.getLibraryIDFromGroupID(groupID);
    if (
      typeof libraryID !== "number" ||
      !Number.isSafeInteger(libraryID) ||
      libraryID <= 0
    ) {
      throw new Error("Zotero 群组库不可用，请检查群组访问权限或重新选择附件");
    }
    return libraryID;
  }
  if (
    ref.library !== userLibraryRef() &&
    !(
      ref.library.startsWith("local:") &&
      ref.library === `local:${Zotero.Users.getLocalUserKey()}`
    )
  ) {
    throw new Error("Zotero 用户库身份已变化，请登录原账户或重新选择附件");
  }
  return Zotero.Libraries.userLibraryID;
}

/** Resolve the current local item ID only through the named library and key. */
export function resolveZoteroAttachmentItem(
  ref: ZoteroAttachmentRef,
): Zotero.Item {
  const valid = normalizeZoteroAttachment(ref);
  if (!valid) throw new Error("Zotero attachment reference is missing");
  const libraryID = libraryIDFor(valid);
  const item = Zotero.Items.getByLibraryAndKey(libraryID, valid.key);
  if (!item || item.libraryID !== libraryID || item.key !== valid.key) {
    throw new Error("原 Zotero 文献库中找不到附件，请同步文献库或重新选择附件");
  }
  checkAttachment(item);
  return item;
}

/**
 * Capture the original item when persisting a selected PDF. Keep existing
 * references as they are, including on a machine awaiting library sync.
 */
export function storedPdfContext(context: PaperContextRef): PaperContextRef {
  const pdf = { ...context, contentSourceMode: "pdf" as const };
  if (pdf.zoteroAttachment) return pdf;
  const item = Zotero.Items?.get?.(pdf.contextItemId);
  if (
    item?.isAttachment?.() &&
    !item.deleted &&
    item.key &&
    item.attachmentContentType === "application/pdf" &&
    (!pdf.libraryID || item.libraryID === pdf.libraryID) &&
    (item.parentID || item.id) === pdf.itemId
  )
    pdf.zoteroAttachment = zoteroAttachmentForItem(item);
  return pdf;
}

/** Refresh display IDs for available PDF references without hiding offline history. */
export function reopenedPdfContext(context: PaperContextRef): PaperContextRef {
  const pdf = { ...context, contentSourceMode: "pdf" as const };
  if (!pdf.zoteroAttachment) return pdf;
  try {
    const item = resolveZoteroAttachmentItem(pdf.zoteroAttachment);
    return {
      ...pdf,
      libraryID: item.libraryID,
      contextItemId: item.id,
      itemId: item.parentID || item.id,
    };
  } catch {
    // The send path resolves the key again and reports the specific error
    return pdf;
  }
}

/** Find only this attachment's current local path after Zotero sync or relocation. */
export async function resolveZoteroAttachmentPath(
  ref: ZoteroAttachmentRef,
): Promise<string> {
  const item = resolveZoteroAttachmentItem(ref);
  const path = await item.getFilePathAsync();
  if (typeof path !== "string" || !path) {
    throw new Error("Zotero 附件文件缺失，请重新下载或定位文件");
  }
  return path;
}

/** Read the current file and reject changed bytes when the reference has a hash. */
export async function readZoteroAttachment(
  ref: ZoteroAttachmentRef,
  read: (path: string) => Promise<Uint8Array>,
): Promise<{ path: string; bytes: Uint8Array }> {
  const path = await resolveZoteroAttachmentPath(ref);
  let bytes: Uint8Array;
  try {
    bytes = await read(path);
  } catch {
    throw new Error("无法读取 Zotero 附件文件，请检查文件是否已下载及访问权限");
  }
  if (!ArrayBuffer.isView(bytes))
    throw new Error("Zotero 附件读取器没有返回有效的二进制内容");
  const view = bytes as ArrayBufferView;
  const currentBytes = new Uint8Array(
    view.buffer,
    view.byteOffset,
    view.byteLength,
  );
  if (ref.sha256) {
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new Uint8Array(currentBytes),
    );
    const hash = Array.from(new Uint8Array(digest), (part) =>
      part.toString(16).padStart(2, "0"),
    ).join("");
    if (hash !== ref.sha256)
      throw new Error("Zotero 附件内容已变化，请重新添加附件以更新引用");
  }
  return { path, bytes: currentBytes };
}
