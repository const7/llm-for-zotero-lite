import {
  openWebDav,
  WebDavConflict,
  type DavFile,
  type WebDavStore,
} from "../sync/webdav";
import { zoteroAttachmentIdentity } from "../../utils/zoteroAttachment";
import type { MineruSyncMetadata } from "./mineruSyncMetadata";
import { sha256Hex } from "../sync/syncPackage";
import { readStringPref } from "../../utils/pluginPrefs";

export type MineruDavCandidate = {
  name: string;
  etag: string;
  bytes: Uint8Array;
  metadata: MineruSyncMetadata;
};

/** Prefix a package using stable library identity and PDF attachment key. */
export function mineruDavName(source: Zotero.Item): string {
  const ref = zoteroAttachmentIdentity(source);
  return `cache-${ref.library.replace(/:/g, "-")}-${ref.key}-`;
}

/** Parse only the names this version can safely own or remove. */
export function parseMineruDavName(name: string) {
  const match =
    /^cache-(u-[1-9]\d*|g-[1-9]\d*|local-[A-Za-z0-9]+)-([A-Z0-9]{8})-([a-f0-9]{32}|none)-(fnv1a32-[a-f0-9]{8})-([a-f0-9]{64})\.zip$/.exec(
      name,
    );
  if (!match) return null;
  return {
    library: match[1].replace("-", ":"),
    key: match[2],
    pdfMd5: match[3],
    contentHash: match[4],
    sha256: match[5],
  };
}

/** Bind source, PDF fingerprint, cache fingerprint and archive bytes. */
export async function mineruDavArchiveName(
  source: Zotero.Item,
  bytes: Uint8Array,
  metadata: MineruSyncMetadata,
): Promise<string> {
  const pdfMd5 = /^[a-f0-9]{32}$/i.test(metadata.sourcePdfMd5 || "")
    ? metadata.sourcePdfMd5!.toLowerCase()
    : "none";
  if (!/^fnv1a32-[a-f0-9]{8}$/.test(metadata.cacheContentHash || ""))
    throw new Error("Invalid MinerU cache fingerprint.");
  return (
    mineruDavName(source) +
    pdfMd5 +
    "-" +
    metadata.cacheContentHash +
    "-" +
    (await sha256Hex(bytes)) +
    ".zip"
  );
}

/** Open MinerU storage only after the common WebDAV and MinerU gates pass. */
export async function openMineruDav(): Promise<WebDavStore> {
  return openWebDav("mineru");
}

/** Index one account's metadata without holding transfer credentials. */
export type MineruDavIndex = {
  bySource: Map<string, DavFile[]>;
  byPdf: Map<string, DavFile[]>;
};

/** List once per batch. A source key and a matching copy may refer to the same archive. */
export async function readMineruIndex(
  store: WebDavStore,
): Promise<MineruDavIndex> {
  const index: MineruDavIndex = { bySource: new Map(), byPdf: new Map() };
  /** Append a file to the list for a source or a PDF fingerprint. */
  function add(map: Map<string, DavFile[]>, key: string, file: DavFile): void {
    const files = map.get(key);
    if (files) files.push(file);
    else map.set(key, [file]);
  }
  for (const file of (await store.list("mineru")).values()) {
    const entry = parseMineruDavName(file.name);
    if (!entry) continue;
    add(index.bySource, entry.library + ":" + entry.key, file);
    if (entry.pdfMd5 !== "none") add(index.byPdf, entry.pdfMd5, file);
  }
  return index;
}

/** Get the packages for this library and attachment, without reading the PDF. */
export function packagesForSource(
  index: MineruDavIndex,
  source: Zotero.Item,
): DavFile[] {
  const ref = zoteroAttachmentIdentity(source);
  return index.bySource.get(ref.library + ":" + ref.key) ?? [];
}

let availability:
  | { scope: string; expires: number; result: Promise<MineruDavIndex> }
  | undefined;

/** Coalesce concurrent UI rows and briefly reuse only their directory listing.
 * Callers check the sync switches first. Restoring or deleting always revalidates.
 */
export async function hasMineruDavName(source: Zotero.Item): Promise<boolean> {
  const scope =
    readStringPref("syncWebDavScope") + ":" + Zotero.Users.getCurrentUserID();
  if (
    !availability ||
    availability.scope !== scope ||
    availability.expires < Date.now()
  ) {
    const result = openMineruDav().then(readMineruIndex);
    availability = { scope, expires: Date.now() + 5000, result };
  }
  const current = availability;
  try {
    return packagesForSource(await current.result, source).length > 0;
  } catch (error) {
    if (availability === current) availability = undefined;
    throw error;
  }
}

/** Verify that archive metadata, filename and the original PDF fingerprint agree. */
export function metadataMatchesName(
  metadata: MineruSyncMetadata | null,
  info: NonNullable<ReturnType<typeof parseMineruDavName>>,
): boolean {
  return Boolean(
    metadata &&
    metadata.sourceAttachmentKey === info.key &&
    metadata.sourceLibrary === info.library &&
    metadata.cacheContentHash === info.contentHash &&
    (metadata.sourcePdfMd5?.toLowerCase() || "none") === info.pdfMd5,
  );
}

/** Validate only files for this source or a byte-identical copy of its PDF. */
export async function findMineruDavPackages(
  store: WebDavStore,
  source: Zotero.Item,
  parse: (bytes: Uint8Array) => MineruSyncMetadata | null,
  pdfMd5?: string | null,
  snapshot?: MineruDavIndex,
): Promise<MineruDavCandidate[]> {
  store.assertActive();
  const index = snapshot ?? (await readMineruIndex(store));
  const hash = pdfMd5?.toLowerCase();
  const files = new Set(packagesForSource(index, source));
  if (hash) for (const file of index.byPdf.get(hash) ?? []) files.add(file);
  const candidates: MineruDavCandidate[] = [];
  for (const file of files) {
    const info = parseMineruDavName(file.name)!;
    if (hash && info.pdfMd5 !== "none" && info.pdfMd5 !== hash) continue;
    const bytes = await store.get("mineru", file.name, file.etag);
    if ((await sha256Hex(bytes)) !== info.sha256) continue;
    const metadata = parse(bytes);
    if (!metadata || !metadataMatchesName(metadata, info)) continue;
    candidates.push({ name: file.name, etag: file.etag, bytes, metadata });
  }
  return candidates;
}

/** Conditionally publish without deleting an older, valid remote version. */
export async function putMineruDavPackage(
  store: WebDavStore,
  source: Zotero.Item,
  bytes: Uint8Array,
  contentHash: string,
  parse: (bytes: Uint8Array) => MineruSyncMetadata | null,
  matches: (bytes: Uint8Array, hash: string) => boolean,
  snapshot?: MineruDavIndex,
): Promise<"published" | "up_to_date"> {
  const metadata = parse(bytes);
  if (!metadata) throw new Error("Invalid MinerU package metadata.");
  const identity = zoteroAttachmentIdentity(source);
  if (
    metadata.sourceLibrary !== identity.library ||
    metadata.sourceAttachmentKey !== identity.key
  )
    throw new Error("MinerU package source identity mismatch.");
  const name = await mineruDavArchiveName(source, bytes, metadata);
  for (let attempt = 0; attempt < 3; attempt++) {
    store.assertActive();
    const index =
      attempt === 0 && snapshot ? snapshot : await readMineruIndex(store);
    for (const file of packagesForSource(index, source)) {
      const info = parseMineruDavName(file.name);
      if (
        !info ||
        !metadataMatchesName(metadata, info) ||
        info.contentHash !== contentHash
      )
        continue;
      const current = await store.get("mineru", file.name, file.etag);
      if (
        (await sha256Hex(current)) === info.sha256 &&
        metadataMatchesName(parse(current), info) &&
        matches(current, contentHash)
      )
        return "up_to_date";
    }
    try {
      await store.put("mineru", name, bytes, null);
      availability = undefined;
      return "published";
    } catch (error) {
      try {
        store.assertActive();
        const published = (await store.list("mineru")).get(name);
        if (published) {
          availability = undefined;
          const current = await store.get("mineru", name, published.etag);
          if ((await sha256Hex(current)) === (await sha256Hex(bytes)))
            return "up_to_date";
        }
      } catch {
        throw error;
      }
      if (!(error instanceof WebDavConflict) || attempt === 2) throw error;
    }
  }
  throw new WebDavConflict();
}

/** Remove only one observed Lite package version. */
export async function removeMineruDavPackage(
  store: WebDavStore,
  name: string,
  etag: string,
): Promise<void> {
  store.assertActive();
  await store.remove("mineru", name, etag);
  availability = undefined;
}
