/** Package fields shared by MinerU cache validation and WebDAV transport. */
export const MINERU_SYNC_PACKAGE_KIND = "llm-for-zotero/mineru-cache";
export const MINERU_SYNC_PACKAGE_VERSION = 1;

export type MineruSyncMetadata = {
  kind: typeof MINERU_SYNC_PACKAGE_KIND;
  version: typeof MINERU_SYNC_PACKAGE_VERSION;
  createdAt: string;
  generatedAt?: string;
  updatedAt?: string;
  addonName: string;
  addonVersion: string;
  mineruCacheVersion?: string;
  cacheContentHash?: string;
  attachmentId?: number;
  attachmentKey?: string;
  sourceAttachmentKey: string;
  sourceLibrary?: string;
  sourceAttachmentFilename?: string;
  /**
   * MD5 of the PDF file the cache was made from, as Zotero computes it.
   * Proves a package belongs to a PDF whose key has changed (a copy to
   * another library, or an export and import) once Zotero's copy link is
   * gone. Packages made before this field existed have none.
   */
  sourcePdfMd5?: string;
  parentItemKey?: string;
  parsedAt?: string;
};
