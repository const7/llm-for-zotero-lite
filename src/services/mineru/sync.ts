import { unzipSync, zipSync } from "fflate";
import { config, version as addonVersion } from "../../../package.json";
import { joinLocalPath } from "../../utils/localPath";
import {
  getIOUtils,
  getOSFile,
  pathExists,
  writeFileBytes,
} from "../../utils/geckoFs";
import { isMineruSyncEnabled } from "../../utils/mineruConfig";
import {
  buildAndWriteManifest,
  ensureManifest,
  finalizeExistingMineruCache,
  finalizeMineruCacheFiles,
  getMineruCacheDir,
  getMineruItemDir,
  hasCachedMineruMd,
  hasPendingCacheWrite,
  invalidateMineruMd,
  isDurableMineruCacheArtifactPath,
  MINERU_SOURCE_PROVENANCE_FILE,
  readMineruSourceProvenance,
  writeMineruSourceProvenanceForAttachment,
  withMineruCacheWrite,
  type MineruCacheFile,
  getAttachmentFilename,
  getParentItem,
  getItemKey,
} from "./mineruCache";
import { paperTextStore } from "../paperContent/paperTextStore";
import { escapeRegExp } from "../../core/values";
import {
  zoteroAttachmentForItem,
  zoteroAttachmentIdentity,
} from "../../utils/zoteroAttachment";
import {
  findMineruDavPackages,
  hasMineruDavName,
  metadataMatchesName,
  packagesForSource,
  readMineruIndex,
  openMineruDav,
  parseMineruDavName,
  putMineruDavPackage,
  removeMineruDavPackage,
} from "./mineruWebDav";
import { sha256Hex } from "../sync/syncPackage";

export const MINERU_SYNC_PACKAGE_KIND = "llm-for-zotero/mineru-cache";
export const MINERU_SYNC_PACKAGE_VERSION = 1;
export const MINERU_SYNC_ATTACHMENT_TITLE_PREFIX =
  "[LLM for Zotero] MinerU cache";
export const MINERU_SYNC_METADATA_FILE = "_llm_sync.json";
export const MINERU_LOCAL_SYNC_STATE_FILE = "_llm_sync_state.json";
export const MINERU_CACHE_VERSION = "mineru-cache-v1";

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

export type MineruAvailabilityStatus = "missing" | "local" | "synced" | "both";

export type MineruAvailability = {
  status: MineruAvailabilityStatus;
  localCached: boolean;
  syncedPackage: boolean;
  attachmentId: number;
};

export type MineruAvailabilityOptions = {
  /**
   * When false, a correctly named WebDAV package is enough to mark sync
   * availability. UI scans use this cheap path; restore/repair still validate
   * package bytes before writing local cache files.
   */
  validateSyncedPackage?: boolean;
};

export type MineruSyncPublishResult = {
  status:
    | "published"
    | "up_to_date"
    | "disabled"
    | "not_found"
    | "not_pdf"
    | "missing_key"
    | "no_cache"
    | "unsupported_io"
    | "error";
  attachmentId: number;
  packageAttachmentId?: number;
  reason?: string;
};

export type MineruSyncRestoreResult = {
  status:
    | "restored"
    | "disabled"
    | "already_cached"
    | "busy"
    | "not_pdf"
    | "missing_key"
    | "not_found"
    | "no_package"
    | "invalid_package"
    | "error";
  attachmentId: number;
  packageAttachmentId?: number;
  localContentHash?: string;
  packageContentHash?: string;
  diverged?: boolean;
  reason?: string;
};

export type MineruSyncMigrationResult = {
  scanned: number;
  published: number;
  restored: number;
  upToDate: number;
  diverged: number;
  skipped: number;
  failed: number;
};

export type MineruSyncMigrationOptions = {
  batchSize?: number;
  yieldMs?: number;
  onProgress?: (result: MineruSyncMigrationResult) => void;
};

export type MineruSyncCleanupResult = {
  deleted: number;
  failed: number;
};

export type MineruCacheRepairResult = {
  checked: number;
  restored: number;
  /** Older sync packages given their PDF's fingerprint. */
  fingerprinted: number;
  removedOrphanCaches: number;
  removedOrphanSyncPackages: number;
  failed: number;
};

export type MineruCacheRepairOptions = {
  batchSize?: number;
  yieldMs?: number;
  onProgress?: (result: MineruCacheRepairResult) => void;
};

export type MineruAttachmentCleanupResult = {
  attachmentId: number;
  localCacheDeleted: boolean;
  removedSyncPackages: number;
  failed: number;
  skippedReason?:
    | "invalid_attachment_id"
    | "not_attachment"
    | "not_pdf"
    | "live_attachment_not_removed"
    | "sync_package_attachment"
    | "no_artifacts";
};

type MineruLocalSyncState = {
  kind: typeof MINERU_SYNC_PACKAGE_KIND;
  restoredAt: string;
  sourceAttachmentKey: string;
  sourceLibrary?: string;
  packageAttachmentId?: number;
  cacheContentHash: string;
};

type ExtractedMineruSyncPackage = {
  metadata: MineruSyncMetadata;
  mdContent: string;
  files: MineruCacheFile[];
  contentHash: string;
};

function coerceToUint8Array(
  data: Uint8Array | ArrayBuffer | null | undefined,
): Uint8Array | null {
  if (!data) return null;
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    const view = data as ArrayBufferView;
    return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  }
  const buf = data as unknown as { byteLength?: unknown };
  if (typeof buf.byteLength === "number") {
    try {
      return new Uint8Array(data as unknown as ArrayBuffer);
    } catch {
      return null;
    }
  }
  return null;
}

async function readFileBytes(path: string): Promise<Uint8Array | null> {
  const io = getIOUtils();
  if (io?.read) {
    try {
      return coerceToUint8Array(await io.read(path));
    } catch {
      /* fall through */
    }
  }
  const osFile = getOSFile();
  if (osFile?.read) {
    try {
      return coerceToUint8Array(await osFile.read(path));
    } catch {
      return null;
    }
  }
  return null;
}

function updateFnv1a(hash: number, byte: number): number {
  hash ^= byte & 0xff;
  return Math.imul(hash, 0x01000193) >>> 0;
}

function hashBytes(hash: number, bytes: Uint8Array): number {
  let next = hash >>> 0;
  for (let i = 0; i < bytes.length; i++) {
    next = updateFnv1a(next, bytes[i]);
  }
  return next;
}

function isMineruManifestEntryPath(relativePath: string): boolean {
  const normalized = normalizePackagePath(relativePath);
  if (!normalized) return false;
  const parts = normalized.split("/");
  return parts[parts.length - 1] === "manifest.json";
}

/**
 * Content hash of a MinerU cache. `manifest.json` is excluded: it is derived
 * from `full.md` plus the content list and is rebuilt whenever the plugin's
 * manifest format changes, so hashing it would report every synced cache as
 * divergent after an upgrade — deleting the local cache, restoring the stale
 * package and republishing a new attachment for every paper.
 *
 * `includeDerivedManifest` reproduces the older formula, so packages published
 * by a previous version still validate.
 */
function computeCacheEntriesContentHash(
  entries: Record<string, Uint8Array>,
  options: {
    includeSourceProvenance?: boolean;
    includeDerivedManifest?: boolean;
  } = {},
): string {
  const encoder = new TextEncoder();
  let hash = 0x811c9dc5;
  for (const path of Object.keys(entries).sort()) {
    const normalizedPath = normalizePackagePath(path);
    if (!normalizedPath) continue;
    if (
      normalizedPath === MINERU_SYNC_METADATA_FILE ||
      normalizedPath === MINERU_LOCAL_SYNC_STATE_FILE ||
      (!options.includeDerivedManifest &&
        isMineruManifestEntryPath(normalizedPath)) ||
      (!options.includeSourceProvenance &&
        isMineruSourceProvenanceEntryPath(normalizedPath))
    ) {
      continue;
    }
    hash = hashBytes(hash, encoder.encode(normalizedPath));
    hash = updateFnv1a(hash, 0);
    hash = hashBytes(hash, entries[path]);
    hash = updateFnv1a(hash, 0xff);
  }
  return `fnv1a32-${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

async function removePath(path: string): Promise<void> {
  const io = getIOUtils();
  if (io?.remove) {
    try {
      await io.remove(path, { recursive: true, ignoreAbsent: true });
      return;
    } catch {
      /* fall through */
    }
  }
  const osFile = getOSFile();
  if (osFile?.remove) {
    try {
      await osFile.remove(path, { ignoreAbsent: true });
    } catch {
      /* ignore */
    }
  }
}

function normalizePackagePath(value: string): string | null {
  const raw = (value || "").trim();
  if (!raw) return null;
  if (/^(?:[A-Za-z]:|[\\/]{2}|[\\/])/.test(raw)) return null;
  const parts = raw.replace(/\\/g, "/").split("/").filter(Boolean);
  if (!parts.length) return null;
  if (parts.some((part) => part === "." || part === "..")) return null;
  return parts.join("/");
}

function isMineruContentListPackageBasename(value: string): boolean {
  return value === "content_list.json" || value.endsWith("_content_list.json");
}

function isLegacyMineruContentListPackageEntry(relativePath: string): boolean {
  const parts = relativePath.split("/").filter(Boolean);
  if (!parts.length) return false;
  if (parts[0]?.toLowerCase() === "__macosx") return false;
  if (parts.includes(".DS_Store")) return false;
  if (parts.length === 1) {
    return isMineruContentListPackageBasename(parts[0]);
  }
  return (
    parts.length === 2 &&
    parts[0]?.toLowerCase() === "auto" &&
    isMineruContentListPackageBasename(parts[1])
  );
}

export function shouldIncludeMineruCachePackageEntry(
  relativePath: string,
): boolean {
  const normalized = normalizePackagePath(relativePath);
  if (!normalized) return false;
  if (normalized === MINERU_LOCAL_SYNC_STATE_FILE) return false;
  return (
    isDurableMineruCacheArtifactPath(normalized) ||
    isLegacyMineruContentListPackageEntry(normalized)
  );
}

function isMineruSourceProvenanceEntryPath(relativePath: string): boolean {
  const normalized = normalizePackagePath(relativePath);
  if (!normalized) return false;
  const parts = normalized.split("/");
  return parts[parts.length - 1] === MINERU_SOURCE_PROVENANCE_FILE;
}

function normalizeAbsolutePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+$/g, "");
}

function toRelativePath(rootPath: string, filePath: string): string | null {
  const root = normalizeAbsolutePath(rootPath);
  const file = normalizeAbsolutePath(filePath);
  if (file === root) return null;
  const prefix = `${root}/`;
  if (!file.startsWith(prefix)) return null;
  return file.slice(prefix.length);
}

async function listCacheFiles(
  rootPath: string,
): Promise<Array<{ absolutePath: string; relativePath: string }>> {
  const io = getIOUtils();
  if (!io?.getChildren) return [];

  const out: Array<{ absolutePath: string; relativePath: string }> = [];
  const visit = async (dirPath: string): Promise<void> => {
    let children: string[];
    try {
      children = await io.getChildren!(dirPath);
    } catch {
      return;
    }

    for (const childPath of children) {
      const bytes = await readFileBytes(childPath);
      if (bytes) {
        const relativePath = toRelativePath(rootPath, childPath);
        if (relativePath) {
          out.push({ absolutePath: childPath, relativePath });
        }
        continue;
      }
      await visit(childPath);
    }
  };

  await visit(rootPath);
  return out;
}

function getAttachmentTitle(item: Zotero.Item): string {
  try {
    const title = item.getField?.("title");
    if (typeof title === "string" && title.trim()) return title.trim();
  } catch {
    /* ignore */
  }
  return getAttachmentFilename(item) || `Attachment ${item.id}`;
}

export function isPdfAttachment(item: Zotero.Item | null | undefined): boolean {
  return Boolean(
    item?.isAttachment?.() && item.attachmentContentType === "application/pdf",
  );
}

function isDeletedItem(item: Zotero.Item | null | undefined): boolean {
  return Boolean(
    (item as unknown as { deleted?: unknown } | null | undefined)?.deleted,
  );
}

/** Enumerate library IDs available in this profile for an explicit batch. */
function getKnownLibraryIds(): number[] {
  const ids = new Set<number>();
  const librariesApi = (
    Zotero as unknown as {
      Libraries?: {
        getAll?: () => Array<{ libraryID?: unknown }>;
        userLibraryID?: unknown;
      };
    }
  ).Libraries;

  try {
    for (const library of librariesApi?.getAll?.() || []) {
      const id = Number(library.libraryID);
      if (Number.isFinite(id) && id > 0) ids.add(Math.floor(id));
    }
  } catch {
    /* fall through to user library */
  }

  const userLibraryID = Number(librariesApi?.userLibraryID);
  if (Number.isFinite(userLibraryID) && userLibraryID > 0) {
    ids.add(Math.floor(userLibraryID));
  }
  return [...ids];
}

const MINERU_SYNC_PACKAGE_TITLE_PATTERN = new RegExp(
  `^${escapeRegExp(MINERU_SYNC_ATTACHMENT_TITLE_PREFIX)} (\\S+)\\.zip$`,
);

/**
 * The source attachment key that a package title built by
 * `buildPackageTitle` names, or null for any other title. Package title and
 * metadata are written from the same key, so a title naming another key
 * rules the package out without reading its bytes.
 */
export function parseMineruSyncPackageTitleKey(title: string): string | null {
  const match = MINERU_SYNC_PACKAGE_TITLE_PATTERN.exec(title.trim());
  return match ? match[1] : null;
}

function getPackageAttachmentSearchText(item: Zotero.Item): string {
  return `${getAttachmentTitle(item)} ${getAttachmentFilename(item)}`.trim();
}

export function isMineruSyncPackageTitle(value: string): boolean {
  return value.trim().startsWith(MINERU_SYNC_ATTACHMENT_TITLE_PREFIX);
}

export function isMineruSyncPackageAttachment(item: Zotero.Item): boolean {
  if (!item?.isAttachment?.()) return false;
  return isMineruSyncPackageTitle(getPackageAttachmentSearchText(item));
}

/** Record the source attachment and PDF fingerprint with a packaged parse result. */
async function createMetadata(
  sourceAttachment: Zotero.Item,
  cacheContentHash: string,
): Promise<MineruSyncMetadata> {
  const parentItem = getParentItem(sourceAttachment);
  const now = new Date().toISOString();
  const localProvenance = await readMineruSourceProvenance(sourceAttachment.id);
  return {
    kind: MINERU_SYNC_PACKAGE_KIND,
    version: MINERU_SYNC_PACKAGE_VERSION,
    createdAt: now,
    generatedAt: now,
    updatedAt: now,
    addonName: config.addonName,
    addonVersion,
    mineruCacheVersion: MINERU_CACHE_VERSION,
    cacheContentHash,
    attachmentId: sourceAttachment.id,
    attachmentKey: getItemKey(sourceAttachment),
    sourceAttachmentKey: getItemKey(sourceAttachment),
    sourceLibrary: zoteroAttachmentForItem(sourceAttachment).library,
    sourceAttachmentFilename: getAttachmentFilename(sourceAttachment),
    sourcePdfMd5: (await getPdfMd5(sourceAttachment)) || undefined,
    parentItemKey: getItemKey(parentItem),
    parsedAt: localProvenance?.parsedAt,
  };
}

/** Validate source identifiers before using remote package metadata. */
function parseMineruSyncMetadata(data: Uint8Array): MineruSyncMetadata | null {
  try {
    const parsed = JSON.parse(
      new TextDecoder("utf-8").decode(data),
    ) as Partial<MineruSyncMetadata>;
    if (
      parsed.kind !== MINERU_SYNC_PACKAGE_KIND ||
      parsed.version !== MINERU_SYNC_PACKAGE_VERSION ||
      typeof parsed.sourceAttachmentKey !== "string" ||
      !parsed.sourceAttachmentKey.trim() ||
      (parsed.sourcePdfMd5 !== undefined &&
        (typeof parsed.sourcePdfMd5 !== "string" ||
          !/^[a-f0-9]{32}$/i.test(parsed.sourcePdfMd5)))
    ) {
      return null;
    }
    return parsed as MineruSyncMetadata;
  } catch {
    return null;
  }
}

/** Read only bounded package metadata, returning null for an invalid archive. */
export function readMineruSyncMetadataFromPackageBytes(
  zipBytes: Uint8Array,
): MineruSyncMetadata | null {
  try {
    // Inflate only the metadata entry, not the cache files.
    const entries = unzipSync(zipBytes, {
      filter: (file) =>
        file.name === MINERU_SYNC_METADATA_FILE &&
        file.originalSize <= 1024 * 1024,
    });
    const metadataBytes = entries[MINERU_SYNC_METADATA_FILE];
    return metadataBytes ? parseMineruSyncMetadata(metadataBytes) : null;
  } catch {
    return null;
  }
}

async function collectMineruCachePackageEntries(
  sourceAttachment: Zotero.Item,
): Promise<Record<string, Uint8Array> | null> {
  const sourceKey = getItemKey(sourceAttachment);
  if (!sourceKey || (await hasPendingCacheWrite(sourceAttachment.id)))
    return null;

  const itemDir = getMineruItemDir(sourceAttachment.id);
  if (!(await pathExists(itemDir))) return null;

  try {
    await ensureManifest(sourceAttachment.id);
  } catch {
    try {
      await buildAndWriteManifest(sourceAttachment.id);
    } catch {
      /* manifest remains best-effort */
    }
  }

  const entries: Record<string, Uint8Array> = {};

  for (const file of await listCacheFiles(itemDir)) {
    const normalized = normalizePackagePath(file.relativePath);
    if (!normalized || !shouldIncludeMineruCachePackageEntry(normalized)) {
      continue;
    }
    const bytes = await readFileBytes(file.absolutePath);
    if (!bytes) continue;
    entries[normalized] = bytes;
  }

  if (!entries["full.md"]) return null;
  if (!entries["manifest.json"]) {
    try {
      await buildAndWriteManifest(sourceAttachment.id);
      const manifestBytes = await readFileBytes(
        joinLocalPath(itemDir, "manifest.json"),
      );
      if (manifestBytes) entries["manifest.json"] = manifestBytes;
    } catch {
      /* non-critical */
    }
  }

  if (await hasPendingCacheWrite(sourceAttachment.id)) return null;
  return entries["full.md"] ? entries : null;
}

type MineruSyncPackageContent = {
  entries: Record<string, Uint8Array>;
  contentHash: string;
};

async function collectMineruSyncPackageContent(
  sourceAttachment: Zotero.Item,
): Promise<MineruSyncPackageContent | null> {
  const entries = await collectMineruCachePackageEntries(sourceAttachment);
  if (!entries) return null;
  return { entries, contentHash: computeCacheEntriesContentHash(entries) };
}

/**
 * Zips the cache with its metadata. Kept apart from collecting the content
 * so a package that is already up to date is never zipped, and its PDF
 * never hashed for the metadata.
 */
async function packMineruSyncPackage(
  sourceAttachment: Zotero.Item,
  content: MineruSyncPackageContent,
): Promise<Uint8Array> {
  const metadata = await createMetadata(sourceAttachment, content.contentHash);
  return zipSync(
    {
      ...content.entries,
      [MINERU_SYNC_METADATA_FILE]: new TextEncoder().encode(
        JSON.stringify(metadata, null, 2),
      ),
    },
    { level: 6 },
  );
}

export async function buildMineruSyncPackageBytes(
  sourceAttachment: Zotero.Item,
): Promise<Uint8Array | null> {
  const content = await collectMineruSyncPackageContent(sourceAttachment);
  return content ? packMineruSyncPackage(sourceAttachment, content) : null;
}

async function computeLocalMineruCacheContentHash(
  attachmentId: number,
): Promise<string | null> {
  const itemDir = getMineruItemDir(attachmentId);
  if (!(await pathExists(itemDir))) return null;
  const entries: Record<string, Uint8Array> = {};
  for (const file of await listCacheFiles(itemDir)) {
    const normalized = normalizePackagePath(file.relativePath);
    if (!normalized || !shouldIncludeMineruCachePackageEntry(normalized)) {
      continue;
    }
    const bytes = await readFileBytes(file.absolutePath);
    if (bytes) entries[normalized] = bytes;
  }
  return entries["full.md"] ? computeCacheEntriesContentHash(entries) : null;
}

/** MD5 of the PDF's file as Zotero computes it, or null without a file. */
async function getPdfMd5(pdf: Zotero.Item): Promise<string | null> {
  try {
    const hash = await (
      pdf as unknown as { attachmentHash?: Promise<string | false | undefined> }
    ).attachmentHash;
    return typeof hash === "string" && hash ? hash : null;
  } catch {
    return null;
  }
}

/**
 * A stored hash may come from any formula this plugin has shipped. Older
 * versions hashed the raw package entries instead of the finalized cache
 * entries (69e3af5b), included the source provenance file (6ab0e06e), and
 * included the derived manifest (7402f810). Any of them proves the package.
 * Each formula hashes every entry, so they are tried one at a time, and only
 * after the current formula has not matched.
 */
function matchesShippedContentHashFormula(
  storedHash: string,
  entrySets: Array<Record<string, Uint8Array>>,
): boolean {
  for (const entrySet of entrySets) {
    for (const includeSourceProvenance of [false, true]) {
      for (const includeDerivedManifest of [false, true]) {
        const hash = computeCacheEntriesContentHash(entrySet, {
          includeSourceProvenance,
          includeDerivedManifest,
        });
        if (hash === storedHash) return true;
      }
    }
  }
  return false;
}

/** Validate the bounded archive and content fingerprint before restoring any files. */
function extractPackageFiles(
  zipBytes: Uint8Array,
): ExtractedMineruSyncPackage | null {
  try {
    let expandedSize = 0;
    const zipEntries = unzipSync(zipBytes, {
      /** Cap total uncompressed bytes before allocating archive entries. */
      filter(file) {
        expandedSize += file.originalSize;
        if (expandedSize > 512 * 1024 * 1024)
          throw new Error("MinerU package too large.");
        return true;
      },
    });
    const metadataBytes = zipEntries[MINERU_SYNC_METADATA_FILE];
    const metadata = metadataBytes
      ? parseMineruSyncMetadata(metadataBytes)
      : null;
    const fullMdBytes = zipEntries["full.md"];
    if (!metadata || !fullMdBytes) return null;

    const hashEntries: Record<string, Uint8Array> = {};
    const rawHashEntries: Record<string, Uint8Array> = {};
    const files: MineruCacheFile[] = [];
    for (const [entryPath, data] of Object.entries(zipEntries)) {
      if (entryPath === MINERU_SYNC_METADATA_FILE) continue;
      const normalized = normalizePackagePath(entryPath);
      if (!normalized) continue;
      if (
        normalized.split("/")[0]?.toLowerCase() !== "__macosx" &&
        !normalized.split("/").includes(".DS_Store")
      ) {
        rawHashEntries[normalized] = data;
      }
      if (shouldIncludeMineruCachePackageEntry(normalized)) {
        if (normalized !== "full.md") {
          files.push({ relativePath: normalized, data });
        }
      }
    }

    const finalized = finalizeMineruCacheFiles(
      new TextDecoder("utf-8").decode(fullMdBytes),
      files,
    );
    hashEntries["full.md"] = new TextEncoder().encode(finalized.mdContent);
    for (const file of finalized.files) {
      if (shouldIncludeMineruCachePackageEntry(file.relativePath)) {
        hashEntries[file.relativePath] = file.data;
      }
    }
    hashEntries["manifest.json"] = new TextEncoder().encode(
      JSON.stringify(finalized.manifest),
    );

    const contentHash = computeCacheEntriesContentHash(hashEntries);
    if (
      typeof metadata.cacheContentHash === "string" &&
      metadata.cacheContentHash.trim() &&
      metadata.cacheContentHash !== contentHash &&
      !matchesShippedContentHashFormula(metadata.cacheContentHash, [
        hashEntries,
        rawHashEntries,
      ])
    ) {
      return null;
    }

    return {
      metadata,
      mdContent: finalized.sourceMdContent,
      files: finalized.files,
      contentHash,
    };
  } catch {
    return null;
  }
}

/** Report an exact directory match for UI scans or validate a full remote package. */
export async function hasSyncedMineruPackageForAttachment(
  sourceAttachment: Zotero.Item,
  options: MineruAvailabilityOptions = {},
): Promise<boolean> {
  if (!isPdfAttachment(sourceAttachment) || !isMineruSyncEnabled())
    return false;
  if (options.validateSyncedPackage === false)
    return hasMineruDavName(sourceAttachment);
  return Boolean(await selectDavPackage(sourceAttachment));
}

export async function getMineruAvailabilityForAttachment(
  sourceAttachment: Zotero.Item,
  options: MineruAvailabilityOptions = {},
): Promise<MineruAvailability> {
  const attachmentId = sourceAttachment.id;
  if (!isPdfAttachment(sourceAttachment)) {
    return {
      status: "missing",
      localCached: false,
      syncedPackage: false,
      attachmentId,
    };
  }
  const syncEnabled = isMineruSyncEnabled();
  const [localCached, syncedPackage] = await Promise.all([
    hasCachedMineruMd(attachmentId),
    syncEnabled
      ? hasSyncedMineruPackageForAttachment(sourceAttachment, options)
      : Promise.resolve(false),
  ]);
  return {
    status: localCached
      ? syncedPackage
        ? "both"
        : "local"
      : syncedPackage
        ? "synced"
        : "missing",
    localCached,
    syncedPackage,
    attachmentId,
  };
}

export async function getMineruAvailabilityForAttachmentId(
  attachmentId: number,
  options: MineruAvailabilityOptions = {},
): Promise<MineruAvailability> {
  const item = Zotero.Items.get(attachmentId);
  if (!item) {
    return {
      status: "missing",
      localCached: false,
      syncedPackage: false,
      attachmentId,
    };
  }
  return getMineruAvailabilityForAttachment(item, options);
}

/** Persist the verified source identity next to the local cache for later cleanup. */
async function writeLocalSyncState(params: {
  attachmentId: number;
  sourceAttachmentKey: string;
  sourceLibrary?: string;
  packageAttachmentId?: number;
  cacheContentHash: string;
}): Promise<void> {
  const state: MineruLocalSyncState = {
    kind: MINERU_SYNC_PACKAGE_KIND,
    restoredAt: new Date().toISOString(),
    sourceAttachmentKey: params.sourceAttachmentKey,
    sourceLibrary: params.sourceLibrary,
    packageAttachmentId: params.packageAttachmentId,
    cacheContentHash: params.cacheContentHash,
  };
  await writeFileBytes(
    joinLocalPath(
      getMineruItemDir(params.attachmentId),
      MINERU_LOCAL_SYNC_STATE_FILE,
    ),
    new TextEncoder().encode(JSON.stringify(state, null, 2)),
  );
}

/** Read a previously validated remote identity before an item is erased. */
async function readLocalDavIdentity(attachmentId: number): Promise<{
  library: string;
  key: string;
} | null> {
  const bytes = await readFileBytes(
    joinLocalPath(getMineruItemDir(attachmentId), MINERU_LOCAL_SYNC_STATE_FILE),
  );
  if (!bytes) return null;
  try {
    const state = JSON.parse(
      new TextDecoder().decode(bytes),
    ) as MineruLocalSyncState;
    if (
      state.kind !== MINERU_SYNC_PACKAGE_KIND ||
      !/^(?:u:[1-9]\d*|g:[1-9]\d*|local:[A-Za-z0-9]+)$/.test(
        state.sourceLibrary || "",
      ) ||
      !/^[A-Z0-9]{8}$/.test(state.sourceAttachmentKey)
    )
      return null;
    return { library: state.sourceLibrary!, key: state.sourceAttachmentKey };
  } catch {
    return null;
  }
}

async function writeRestoredSourceProvenance(params: {
  sourceAttachment: Zotero.Item;
  packageAttachmentId?: number;
  cacheContentHash?: string;
}): Promise<void> {
  await writeMineruSourceProvenanceForAttachment(params.sourceAttachment, {
    origin: "restored",
    packageAttachmentId: params.packageAttachmentId,
    cacheContentHash: params.cacheContentHash,
  });
}

async function invalidateMineruRuntimeCache(
  attachmentId: number,
): Promise<void> {
  paperTextStore.invalidateMineruRuntimeText(attachmentId);
}

function cloneMigrationResult(
  result: MineruSyncMigrationResult,
): MineruSyncMigrationResult {
  return { ...result };
}

function yieldToUi(delayMs: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, Math.max(0, delayMs));
  });
}

/** Publish a finished local cache by attachment ID when the user enabled MinerU sync. */
export async function publishMineruCachePackageForAttachment(
  attachmentId: number,
): Promise<MineruSyncPublishResult> {
  return publishDavCache(attachmentId);
}

/** Restore a missing local cache without overwriting existing parsed files. */
export async function ensureMineruRuntimeCacheForAttachment(
  sourceAttachment: Zotero.Item,
): Promise<MineruSyncRestoreResult> {
  return restoreDavCache(sourceAttachment);
}

export async function ensureMineruCacheDirForAttachment(
  sourceAttachment: Zotero.Item | null | undefined,
): Promise<string | undefined> {
  if (!sourceAttachment || !isPdfAttachment(sourceAttachment)) return undefined;
  const attachmentId = sourceAttachment.id;
  try {
    if (await hasCachedMineruMd(attachmentId)) {
      return getMineruItemDir(attachmentId);
    }

    const restored =
      await ensureMineruRuntimeCacheForAttachment(sourceAttachment);
    if (
      (restored.status === "restored" ||
        restored.status === "already_cached") &&
      (await hasCachedMineruMd(attachmentId))
    ) {
      return getMineruItemDir(attachmentId);
    }
  } catch {
    /* fall back to existing non-MinerU paths */
  }
  return undefined;
}

/** Compare local and remote results without overwriting diverged caches. */
export async function repairSyncedMineruCacheForAttachment(
  sourceAttachment: Zotero.Item,
): Promise<MineruSyncRestoreResult> {
  return restoreDavCache(sourceAttachment, true);
}

function normalizeAttachmentId(value: number): number | null {
  const id = Number(value);
  return Number.isFinite(id) && id > 0 ? Math.floor(id) : null;
}

/** Remove the selected local cache and its verified Lite packages. */
export async function deleteMineruCacheArtifactsForAttachment(
  attachmentId: number,
): Promise<MineruAttachmentCleanupResult> {
  return cleanDavArtifacts(attachmentId, false);
}

/**
 * Removes the local cache and the sync packages of a PDF that was trashed
 * or erased. `removedFrom` is the library an erased PDF was in, as Zotero's
 * delete notification gives it.
 */
export async function cleanupMineruArtifactsForRemovedAttachment(
  attachmentId: number,
  removedFrom?: { libraryID?: number },
): Promise<MineruAttachmentCleanupResult> {
  return cleanDavArtifacts(attachmentId, true);
}

/** The PDF attachments of the given libraries. */
async function getPdfAttachmentsInLibraries(
  libraryIds: number[],
): Promise<Zotero.Item[]> {
  const out: Zotero.Item[] = [];
  const seen = new Set<number>();
  /** Include each live PDF once across parent and direct item results. */
  const addPdf = (item: Zotero.Item | null | undefined) => {
    if (
      !item ||
      isDeletedItem(item) ||
      !isPdfAttachment(item) ||
      seen.has(item.id)
    )
      return;
    seen.add(item.id);
    out.push(item);
  };

  for (const libraryID of libraryIds) {
    let allItems: Zotero.Item[];
    try {
      allItems = await Zotero.Items.getAll(libraryID, true, false, false);
    } catch {
      continue;
    }
    for (const item of allItems) {
      if (item?.isRegularItem?.()) {
        for (const attachmentId of item.getAttachments?.() || []) {
          addPdf(Zotero.Items.get(attachmentId));
        }
      } else {
        addPdf(item);
      }
    }
  }
  return out;
}

function cloneRepairResult(
  result: MineruCacheRepairResult,
): MineruCacheRepairResult {
  return { ...result };
}

function basenameOf(path: string): string {
  return normalizeAbsolutePath(path).split("/").pop() || "";
}

function numericCacheIdFromPath(path: string): number | null {
  const basename = basenameOf(path);
  if (!/^\d+$/.test(basename)) return null;
  const id = Number(basename);
  return Number.isFinite(id) && id > 0 ? Math.floor(id) : null;
}

async function listLocalNumericCacheIds(): Promise<number[]> {
  const io = getIOUtils();
  if (!io?.getChildren) return [];
  const cacheDir = getMineruCacheDir();
  try {
    if (!(await pathExists(cacheDir))) return [];
    const children = await io.getChildren(cacheDir);
    const ids: number[] = [];
    for (const child of children) {
      const id = numericCacheIdFromPath(child);
      if (id !== null) ids.push(id);
    }
    return ids;
  } catch {
    return [];
  }
}

/** Repair local files and recover missing caches when WebDAV is enabled. */
export async function repairMineruCaches(
  options: MineruCacheRepairOptions = {},
): Promise<MineruCacheRepairResult> {
  return repairDavCaches(options);
}

/** Reconcile caches with the private directory and report batch progress. */
export async function publishExistingMineruCaches(
  options: MineruSyncMigrationOptions = {},
): Promise<MineruSyncMigrationResult> {
  return publishDavCaches(options);
}

/** Reconcile WebDAV packages using the same conflict checks as publication. */
export async function repairMineruSyncPackages(
  options: MineruSyncMigrationOptions = {},
): Promise<MineruSyncMigrationResult> {
  return publishExistingMineruCaches(options);
}

/** Remove only verifiable MinerU archives in the authorized account. */
export async function cleanSyncedMineruPackages(): Promise<MineruSyncCleanupResult> {
  return cleanDavPackages();
}

/** Take one directory snapshot for the entire user-requested batch. */
async function openMineruBatch() {
  const store = await openMineruDav();
  return { store, index: await readMineruIndex(store) };
}

type MineruBatch = Awaited<ReturnType<typeof openMineruBatch>>;

/** Select the newest verified package, including copies with a matching PDF. */
async function selectDavPackage(source: Zotero.Item, batch?: MineruBatch) {
  const { store, index } = batch ?? (await openMineruBatch());
  store.assertActive();
  if (!index.bySource.size) return null;
  const packages = await findMineruDavPackages(
    store,
    source,
    readMineruSyncMetadataFromPackageBytes,
    await getPdfMd5(source),
    index,
  );
  packages.sort(
    (a, b) => packageTimestamp(b.metadata) - packageTimestamp(a.metadata),
  );
  for (const candidate of packages) {
    const extracted = extractPackageFiles(candidate.bytes);
    if (extracted) return { store, extracted };
  }
  return null;
}

/** Turn package creation time into a stable sorting key. */
function packageTimestamp(metadata: MineruSyncMetadata): number {
  const time = Date.parse(metadata.updatedAt || metadata.createdAt);
  return Number.isFinite(time) ? time : 0;
}

/** Publish the existing local cache with an ETag precondition. */
async function publishDavCache(
  attachmentId: number,
  batch?: MineruBatch,
): Promise<MineruSyncPublishResult> {
  if (!isMineruSyncEnabled()) return { status: "disabled", attachmentId };
  const source = Zotero.Items.get(attachmentId);
  if (!source) return { status: "not_found", attachmentId };
  if (!isPdfAttachment(source)) return { status: "not_pdf", attachmentId };
  if (!getItemKey(source)) return { status: "missing_key", attachmentId };
  try {
    const content = await collectMineruSyncPackageContent(source);
    if (!content) return { status: "no_cache", attachmentId };
    const store = batch?.store ?? (await openMineruDav());
    const bytes = await packMineruSyncPackage(source, content);
    const status = await putMineruDavPackage(
      store,
      source,
      bytes,
      content.contentHash,
      readMineruSyncMetadataFromPackageBytes,
      (current, hash) => extractPackageFiles(current)?.contentHash === hash,
      batch?.index,
    );
    store.assertActive();
    await writeLocalSyncState({
      attachmentId,
      sourceAttachmentKey: getItemKey(source),
      sourceLibrary: zoteroAttachmentIdentity(source).library,
      cacheContentHash: content.contentHash,
    });
    return { status, attachmentId };
  } catch (error) {
    return {
      status: "error",
      attachmentId,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Restore a verified remote cache under the local cache write lock. */
async function restoreDavCache(
  source: Zotero.Item,
  repair = false,
  batch?: MineruBatch,
): Promise<MineruSyncRestoreResult> {
  const attachmentId = source.id;
  if (!isMineruSyncEnabled()) return { status: "disabled", attachmentId };
  if (!isPdfAttachment(source)) return { status: "not_pdf", attachmentId };
  const sourceKey = getItemKey(source);
  if (!sourceKey) return { status: "missing_key", attachmentId };
  try {
    const result = await withMineruCacheWrite<MineruSyncRestoreResult>(
      attachmentId,
      async (write) => {
        if (!repair && (await hasCachedMineruMd(attachmentId))) {
          return { status: "already_cached", attachmentId };
        }
        const selected = await selectDavPackage(source, batch);
        if (!selected?.extracted) return { status: "no_package", attachmentId };
        const packageContentHash = selected.extracted.contentHash;
        const localContentHash = repair
          ? await computeLocalMineruCacheContentHash(attachmentId)
          : null;
        selected.store.assertActive();
        if (localContentHash === packageContentHash) {
          await writeLocalSyncState({
            attachmentId,
            sourceAttachmentKey: sourceKey,
            sourceLibrary: zoteroAttachmentIdentity(source).library,
            cacheContentHash: packageContentHash,
          });
          return {
            status: "already_cached",
            attachmentId,
            localContentHash,
            packageContentHash,
          };
        }
        if (localContentHash) {
          return {
            status: "already_cached",
            attachmentId,
            localContentHash,
            packageContentHash,
            diverged: true,
          };
        }
        // Keep the old cache intact until the replacement is validated.
        await write(selected.extracted.mdContent, selected.extracted.files);
        await writeRestoredSourceProvenance({
          sourceAttachment: source,
          cacheContentHash: packageContentHash,
        });
        await writeLocalSyncState({
          attachmentId,
          sourceAttachmentKey: sourceKey,
          sourceLibrary: zoteroAttachmentIdentity(source).library,
          cacheContentHash: packageContentHash,
        });
        await invalidateMineruRuntimeCache(attachmentId);
        return {
          status: "restored",
          attachmentId,
          localContentHash: localContentHash || undefined,
          packageContentHash,
        };
      },
      { skipIfBusy: true },
    );
    return result ?? { status: "busy", attachmentId };
  } catch (error) {
    return {
      status: "error",
      attachmentId,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Delete a package only when its stable source identity still matches. */
async function removeDavCache(source: Zotero.Item): Promise<number> {
  const identity = zoteroAttachmentIdentity(source);
  return removeDavCacheByIdentity(identity.library, identity.key);
}

/** Remove only archives proven to belong to one saved PDF identity. */
async function removeDavCacheByIdentity(
  library: string,
  key: string,
): Promise<number> {
  if (!isMineruSyncEnabled()) return 0;
  const store = await openMineruDav();
  const prefix = `cache-${library.replace(/:/g, "-")}-${key}-`;
  let removed = 0;
  for (const file of (await store.list("mineru")).values()) {
    if (!file.name.startsWith(prefix)) continue;
    const info = parseMineruDavName(file.name);
    if (!info) continue;
    const bytes = await store.get("mineru", file.name, file.etag);
    if ((await sha256Hex(bytes)) !== info.sha256) continue;
    const metadata = readMineruSyncMetadataFromPackageBytes(bytes);
    if (!metadataMatchesName(metadata, info)) continue;
    await removeMineruDavPackage(store, file.name, file.etag);
    removed++;
  }
  return removed;
}

/** Clean local cache and the exact remote package for a live PDF. */
async function cleanDavArtifacts(
  attachmentId: number,
  removed: boolean,
): Promise<MineruAttachmentCleanupResult> {
  const id = normalizeAttachmentId(attachmentId);
  if (id === null)
    return {
      attachmentId,
      localCacheDeleted: false,
      removedSyncPackages: 0,
      failed: 0,
      skippedReason: "invalid_attachment_id",
    };
  const item = Zotero.Items.get(id);
  if (item && !item.isAttachment?.())
    return {
      attachmentId: id,
      localCacheDeleted: false,
      removedSyncPackages: 0,
      failed: 0,
      skippedReason: "not_attachment",
    };
  if (item && !isPdfAttachment(item))
    return {
      attachmentId: id,
      localCacheDeleted: false,
      removedSyncPackages: 0,
      failed: 0,
      skippedReason: "not_pdf",
    };
  if (removed && item && !isDeletedItem(item))
    return {
      attachmentId: id,
      localCacheDeleted: false,
      removedSyncPackages: 0,
      failed: 0,
      skippedReason: "live_attachment_not_removed",
    };
  const localCacheDeleted = await pathExists(getMineruItemDir(id));
  const savedIdentity = !item ? await readLocalDavIdentity(id) : null;
  let removedSyncPackages = 0;
  let failed = 0;
  if (item && isMineruSyncEnabled()) {
    try {
      removedSyncPackages = await removeDavCache(item);
    } catch {
      failed += 1;
    }
  }
  if (!item && savedIdentity && isMineruSyncEnabled()) {
    try {
      removedSyncPackages = await removeDavCacheByIdentity(
        savedIdentity.library,
        savedIdentity.key,
      );
    } catch {
      failed++;
    }
  }
  await invalidateMineruMd(id);
  await invalidateMineruRuntimeCache(id);
  return {
    attachmentId: id,
    localCacheDeleted,
    removedSyncPackages,
    failed,
  };
}

/** Repair local caches and restore verified remote packages without library writes. */
async function repairDavCaches(
  options: MineruCacheRepairOptions,
): Promise<MineruCacheRepairResult> {
  const result: MineruCacheRepairResult = {
    checked: 0,
    restored: 0,
    fingerprinted: 0,
    removedOrphanCaches: 0,
    removedOrphanSyncPackages: 0,
    failed: 0,
  };
  const batch = isMineruSyncEnabled() ? await openMineruBatch() : undefined;
  const attachments = await getPdfAttachmentsInLibraries(getKnownLibraryIds());
  const activeIds = new Set(attachments.map((item) => item.id));
  for (const id of await listLocalNumericCacheIds()) {
    if (activeIds.has(id)) continue;
    try {
      // An incomplete library scan cannot prove an item was erased
      if (Zotero.Items.get(id)) continue;
      await removePath(getMineruItemDir(id));
      result.removedOrphanCaches++;
    } catch {
      result.failed++;
    }
  }
  for (const item of attachments) {
    result.checked++;
    try {
      if (await hasCachedMineruMd(item.id)) {
        if (await finalizeExistingMineruCache(item.id))
          await invalidateMineruRuntimeCache(item.id);
      } else if (batch && packagesForSource(batch.index, item).length) {
        const restored = await restoreDavCache(item, true, batch);
        if (restored.status === "restored") result.restored++;
        if (restored.status === "error") result.failed++;
      }
    } catch {
      result.failed++;
    }
    if (result.checked % Math.max(1, options.batchSize || 20) === 0) {
      options.onProgress?.(cloneRepairResult(result));
      await yieldToUi(options.yieldMs ?? 10);
    }
  }
  options.onProgress?.(cloneRepairResult(result));
  return result;
}

/** Publish and reconcile every known local PDF cache to the private folder. */
async function publishDavCaches(
  options: MineruSyncMigrationOptions,
): Promise<MineruSyncMigrationResult> {
  const result: MineruSyncMigrationResult = {
    scanned: 0,
    published: 0,
    restored: 0,
    upToDate: 0,
    diverged: 0,
    skipped: 0,
    failed: 0,
  };
  if (!isMineruSyncEnabled()) return result;
  const batch = await openMineruBatch();
  const attachments = await getPdfAttachmentsInLibraries(getKnownLibraryIds());
  for (const item of attachments) {
    batch.store.assertActive();
    result.scanned++;
    // Look up copies by PDF hash on demand, never hash an entire library
    if (packagesForSource(batch.index, item).length) {
      const restored = await restoreDavCache(item, true, batch);
      if (restored.status === "restored") result.restored++;
      else if (restored.diverged) {
        result.diverged++;
        result.skipped++;
      } else if (restored.status === "already_cached") result.upToDate++;
      else if (restored.status === "error") result.failed++;
      else result.skipped++;
    } else if (await hasCachedMineruMd(item.id)) {
      const published = await publishDavCache(item.id, batch);
      if (published.status === "published") result.published++;
      else if (published.status === "up_to_date") result.upToDate++;
      else if (published.status === "error") result.failed++;
      else result.skipped++;
    } else result.skipped++;
    if (result.scanned % Math.max(1, options.batchSize || 5) === 0) {
      options.onProgress?.(cloneMigrationResult(result));
      await yieldToUi(options.yieldMs ?? 25);
    }
  }
  options.onProgress?.(cloneMigrationResult(result));
  return result;
}

/** Remove only readable Lite MinerU packages in the selected account. */
async function cleanDavPackages(): Promise<MineruSyncCleanupResult> {
  const result: MineruSyncCleanupResult = { deleted: 0, failed: 0 };
  if (!isMineruSyncEnabled()) return result;
  const store = await openMineruDav();
  for (const file of (await store.list("mineru")).values()) {
    const info = parseMineruDavName(file.name);
    if (!info) continue;
    try {
      const bytes = await store.get("mineru", file.name, file.etag);
      if ((await sha256Hex(bytes)) !== info.sha256) continue;
      const metadata = readMineruSyncMetadataFromPackageBytes(bytes);
      if (metadataMatchesName(metadata, info)) {
        await removeMineruDavPackage(store, file.name, file.etag);
        result.deleted++;
      }
    } catch {
      result.failed++;
    }
  }
  return result;
}
