/** Ignore legacy library-sync records when choosing a paper. Never mutate them. */
const SYNC_ATTACHMENT_TITLE_PREFIX = "[LLM for Zotero] Sync data – ";
const LEGACY_FILES_TITLE_PREFIX = "[LLM for Zotero] Sync files – ";
const CHAT_PICTURES_PARENT_TITLE_PREFIX = "[LLM for Zotero] Chat files – ";

/** Recognize an upstream package without claiming ownership. */
function isSyncAttachmentTitle(title: string): boolean {
  return title.startsWith(SYNC_ATTACHMENT_TITLE_PREFIX);
}

/** Recognize the initial upstream pictures package. */
function isLegacyFilesTitle(title: string): boolean {
  return title.startsWith(LEGACY_FILES_TITLE_PREFIX);
}

/**
 * Whether an item is one of the plugin's own sync items in My Library, any
 * computer's: a data file, a first-format pictures file, a pictures parent,
 * or a picture under one. They are storage, never a paper to chat about.
 */
export function isPluginSyncItem(
  item: Zotero.Item | null | undefined,
): boolean {
  if (!item || item.libraryID !== Zotero.Libraries.userLibraryID) return false;
  /** Read a legacy title without modifying the item or its parent. */
  const titleOf = (target: Zotero.Item | null | undefined) =>
    String(target?.getField?.("title") || "");
  if (item.isAttachment?.()) {
    if (!item.parentID) {
      const title = titleOf(item);
      return isSyncAttachmentTitle(title) || isLegacyFilesTitle(title);
    }
    const parent = Zotero.Items.get(item.parentID) || null;
    return titleOf(parent).startsWith(CHAT_PICTURES_PARENT_TITLE_PREFIX);
  }
  return (
    Boolean(item.isRegularItem?.()) &&
    titleOf(item).startsWith(CHAT_PICTURES_PARENT_TITLE_PREFIX)
  );
}
