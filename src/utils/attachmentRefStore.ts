import { getPluginDb, getZoteroDb } from "../core/zoteroDb";
import { isEphemeralConversationKey } from "../shared/conversationKeySpace";
import { appLogger } from "../core/logging";
import {
  ATTACHMENT_BLOBS_TABLE,
  ensureAttachmentBlobCatalog,
  extractManagedBlobHash,
  messageFileHashes,
  removeAttachmentFile,
  type MessageWithStoredFiles,
} from "../services/attachmentStorage";
import { loadAllKeptMessageCopies } from "../shared/conversationStore/messageRemovals";
import { fileUrlToPath } from "./pathFileUrl";
import {
  installConversationKeyLedgerAgentTriggers,
  isConversationKeyRetiredInMemory,
} from "../shared/conversationKeyLedger";
import {
  areConversationWritesFrozen,
  getConversationWriteGeneration,
  isConversationWriteGenerationCurrent,
} from "../shared/conversationWriteFence";
import { getMaintenanceQueryOptions } from "../core/logging";
import { CONVERSATION_MESSAGE_TABLES } from "../shared/conversationStore/storeTables";
import {
  readStoredMessageFilesJson,
  type StoredMessageFilesJson,
} from "../core/conversations/conversationMessageSql";

// Share the same file catalog with message persistence
export {
  computeSHA256Hex,
  findAttachmentBlobPath,
  persistAttachmentBlob,
  readAttachmentBytes,
} from "../services/attachmentStorage";

export type AttachmentRefOwnerType = "conversation" | "note";

const ATTACHMENT_REFS_TABLE = "llm_for_zotero_attachment_refs";
const ATTACHMENT_REFS_BLOB_INDEX = "llm_for_zotero_attachment_refs_blob_idx";
export const ATTACHMENT_GC_MIN_AGE_MS = 24 * 60 * 60 * 1000;

let refStoreInitTask: Promise<void> | null = null;
let attachmentMutationChain: Promise<void> = Promise.resolve();

/** Run reference maintenance without logging query parameters. */
function queryAttachmentMaintenance(
  sql: string,
  params?: unknown[],
): Promise<unknown> {
  const db = getPluginDb() as unknown as import("../core/zoteroDb").ZoteroDb;
  return db.queryAsync(sql, params, getMaintenanceQueryOptions());
}

async function withAttachmentMutationLock<T>(
  task: () => Promise<T>,
): Promise<T> {
  const previous = attachmentMutationChain;
  let release!: () => void;
  attachmentMutationChain = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await task();
  } finally {
    release();
  }
}

function normalizeOwnerId(ownerId: number): number | null {
  if (!Number.isFinite(ownerId)) return null;
  const normalized = Math.floor(ownerId);
  return normalized > 0 ? normalized : null;
}

function normalizeHashes(hashes: readonly string[]): string[] {
  const unique = new Set<string>();
  for (const raw of hashes) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(trimmed)) continue;
    unique.add(trimmed);
  }
  return Array.from(unique);
}

async function ensureAttachmentRefTables(): Promise<void> {
  if (!refStoreInitTask) {
    const task = (async () => {
      await ensureAttachmentBlobCatalog();
      await getPluginDb().queryAsync(
        `CREATE TABLE IF NOT EXISTS ${ATTACHMENT_REFS_TABLE} (
          owner_type TEXT NOT NULL CHECK(owner_type IN ('conversation', 'note')),
          owner_id INTEGER NOT NULL,
          blob_hash TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY(owner_type, owner_id, blob_hash)
        )`,
      );
      await getPluginDb().queryAsync(
        `CREATE INDEX IF NOT EXISTS ${ATTACHMENT_REFS_BLOB_INDEX}
         ON ${ATTACHMENT_REFS_TABLE} (blob_hash)`,
      );
      await installConversationKeyLedgerAgentTriggers();
    })();
    // Forget a failed setup so the next call tries again. This runs after
    // the assignment, so it also covers a throw before the first await.
    refStoreInitTask = task;
    task.catch(() => {
      if (refStoreInitTask === task) refStoreInitTask = null;
    });
  }
  await refStoreInitTask;
}

async function filterKnownBlobHashes(hashes: string[]): Promise<string[]> {
  if (!hashes.length) return [];
  const placeholders = hashes.map(() => "?").join(", ");
  const rows = (await getPluginDb().queryAsync(
    `SELECT hash FROM ${ATTACHMENT_BLOBS_TABLE} WHERE hash IN (${placeholders})`,
    hashes,
  )) as Array<{ hash?: unknown }> | undefined;
  if (!rows?.length) return [];
  return normalizeHashes(
    rows
      .map((row) => (typeof row.hash === "string" ? row.hash : ""))
      .filter(Boolean),
  );
}

function extractManagedBlobHashesFromNoteHtml(noteHtml: string): string[] {
  if (!noteHtml.trim()) return [];
  const hashes = new Set<string>();
  const hrefPattern = /href\s*=\s*(["'])(.*?)\1/gi;
  let match: RegExpExecArray | null = null;
  while ((match = hrefPattern.exec(noteHtml))) {
    const href = (match[2] || "").trim();
    if (!href) continue;
    const path = fileUrlToPath(href) || href;
    const hash = extractManagedBlobHash(path);
    if (!hash) continue;
    hashes.add(hash);
  }
  return Array.from(hashes);
}

export async function initAttachmentRefStore(): Promise<void> {
  await ensureAttachmentRefTables();
}

export async function replaceOwnerAttachmentRefs(
  ownerType: AttachmentRefOwnerType,
  ownerId: number,
  hashes: readonly string[],
  expectedGeneration?: number,
): Promise<void> {
  const normalizedOwnerId = normalizeOwnerId(ownerId);
  if (!normalizedOwnerId) return;
  // A temporary side chat owns no attachment refs; its blobs are collected.
  if (
    ownerType === "conversation" &&
    isEphemeralConversationKey(normalizedOwnerId)
  ) {
    return;
  }
  const generation =
    ownerType === "conversation"
      ? Number.isFinite(Number(expectedGeneration))
        ? Number(expectedGeneration)
        : getConversationWriteGeneration(normalizedOwnerId)
      : undefined;
  if (
    ownerType === "conversation" &&
    (isConversationKeyRetiredInMemory(normalizedOwnerId) ||
      areConversationWritesFrozen(normalizedOwnerId) ||
      !isConversationWriteGenerationCurrent(normalizedOwnerId, generation || 0))
  ) {
    return;
  }
  await withAttachmentMutationLock(async () => {
    await ensureAttachmentRefTables();
    if (
      ownerType === "conversation" &&
      (isConversationKeyRetiredInMemory(normalizedOwnerId) ||
        areConversationWritesFrozen(normalizedOwnerId) ||
        !isConversationWriteGenerationCurrent(
          normalizedOwnerId,
          generation || 0,
        ))
    ) {
      return;
    }
    const normalizedHashes = await filterKnownBlobHashes(
      normalizeHashes(hashes),
    );
    await getPluginDb().executeTransaction(async () => {
      if (
        ownerType === "conversation" &&
        (isConversationKeyRetiredInMemory(normalizedOwnerId) ||
          areConversationWritesFrozen(normalizedOwnerId) ||
          !isConversationWriteGenerationCurrent(
            normalizedOwnerId,
            generation || 0,
          ))
      ) {
        return;
      }
      await getPluginDb().queryAsync(
        `DELETE FROM ${ATTACHMENT_REFS_TABLE}
         WHERE owner_type = ?
           AND owner_id = ?`,
        [ownerType, normalizedOwnerId],
      );
      if (!normalizedHashes.length) return;
      const now = Date.now();
      for (const hash of normalizedHashes) {
        await getPluginDb().queryAsync(
          `INSERT OR REPLACE INTO ${ATTACHMENT_REFS_TABLE}
            (owner_type, owner_id, blob_hash, updated_at)
           VALUES (?, ?, ?, ?)`,
          [ownerType, normalizedOwnerId, hash, now],
        );
      }
    });
  });
}

export async function clearOwnerAttachmentRefs(
  ownerType: AttachmentRefOwnerType,
  ownerId: number,
): Promise<void> {
  const normalizedOwnerId = normalizeOwnerId(ownerId);
  if (!normalizedOwnerId) return;
  await ensureAttachmentRefTables();
  await getPluginDb().queryAsync(
    `DELETE FROM ${ATTACHMENT_REFS_TABLE}
     WHERE owner_type = ?
       AND owner_id = ?`,
    [ownerType, normalizedOwnerId],
  );
}

/**
 * Remove owner references using the caller's active transaction.  The normal
 * helper initializes the reference tables and is appropriate for ordinary
 * writes; deletion coordination must not open a nested transaction or swallow
 * a database failure after the catalog has been removed.
 */
export async function clearOwnerAttachmentRefsInTransaction(
  ownerType: AttachmentRefOwnerType,
  ownerId: number,
): Promise<void> {
  const normalizedOwnerId = normalizeOwnerId(ownerId);
  const db = getZoteroDb();
  if (!normalizedOwnerId || typeof db?.queryAsync !== "function") return;
  try {
    await db.queryAsync(
      `DELETE FROM ${ATTACHMENT_REFS_TABLE}
       WHERE owner_type = ?
         AND owner_id = ?`,
      [ownerType, normalizedOwnerId],
    );
  } catch (error) {
    // The ref store is lazy; no table means there are no persisted refs. Any
    // other error must abort the owning deletion transaction.
    if (/no such table|no table/i.test(String(error))) return;
    throw error;
  }
}

export async function reconcileNoteAttachmentRefsFromNoteContent(): Promise<void> {
  await ensureAttachmentRefTables();
  const rows = (await getPluginDb().queryAsync(
    `SELECT DISTINCT owner_id AS ownerId
     FROM ${ATTACHMENT_REFS_TABLE}
     WHERE owner_type = 'note'`,
  )) as Array<{ ownerId?: unknown }> | undefined;
  if (!rows?.length) return;

  for (const row of rows) {
    const ownerId = Number(row.ownerId);
    if (!Number.isFinite(ownerId) || ownerId <= 0) continue;
    let note: Zotero.Item | null = null;
    try {
      note = Zotero.Items.get(ownerId) || null;
    } catch (_err) {
      note = null;
    }
    if (!note || (typeof note.isNote === "function" && !note.isNote())) {
      await clearOwnerAttachmentRefs("note", ownerId);
      continue;
    }
    let noteHtml = "";
    try {
      noteHtml = typeof note.getNote === "function" ? note.getNote() || "" : "";
    } catch (_err) {
      noteHtml = "";
    }
    const hashes = extractManagedBlobHashesFromNoteHtml(noteHtml);
    await replaceOwnerAttachmentRefs("note", ownerId, hashes);
  }
}

/** Decode stored file lists without treating unreadable rows as unreferenced. */
function parseStoredFileLists(
  row: StoredMessageFilesJson,
): MessageWithStoredFiles {
  /** Parse a persisted array or stop GC on corrupt metadata. */
  const list = (json: string | undefined): unknown[] => {
    if (!json || json === "[]") return [];
    const parsed = JSON.parse(json) as unknown;
    if (!Array.isArray(parsed)) {
      throw new Error("Stored message file list is not an array");
    }
    return parsed;
  };
  return {
    screenshotImages: list(
      row.screenshotImagesJson,
    ) as MessageWithStoredFiles["screenshotImages"],
    attachments: list(
      row.attachmentsJson,
    ) as MessageWithStoredFiles["attachments"],
    modelAttachments: list(
      row.modelAttachmentsJson,
    ) as MessageWithStoredFiles["modelAttachments"],
    generatedImages: list(
      row.generatedImagesJson,
    ) as MessageWithStoredFiles["generatedImages"],
  };
}

/** Find private media references anywhere in a persisted trace payload. */
function mediaRefHashes(value: unknown): string[] {
  const found = new Set<string>();
  const pending: unknown[] = [value];
  while (pending.length) {
    const entry = pending.pop();
    if (!entry || typeof entry !== "object") continue;
    if (Array.isArray(entry)) {
      pending.push(...entry);
      continue;
    }
    const record = entry as Record<string, unknown>;
    for (const path of [record.storedPath, record.path]) {
      if (typeof path !== "string") continue;
      const hash = extractManagedBlobHash(path);
      if (hash) found.add(hash);
    }
    const media = record.__liteMediaRef;
    if (media && typeof media === "object") {
      for (const hash of normalizeHashes([
        String((media as Record<string, unknown>).hash || ""),
      ]))
        found.add(hash);
    }
    pending.push(...Object.values(record));
  }
  return [...found];
}

/** Read trace and handle refs that can outlive the visible message rows. */
async function loadPersistedAgentMediaHashes(): Promise<Set<string>> {
  const hashes = new Set<string>();
  const specs = [
    { table: "llm_for_zotero_agent_run_events", column: "payload_json" },
    {
      table: "llm_for_zotero_agent_tool_result_handles",
      column: "content_json",
    },
  ];
  for (const { table, column } of specs) {
    const existing = (await queryAttachmentMaintenance(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
      [table],
    )) as Array<{ name?: unknown }> | undefined;
    if (!existing?.length) continue;
    let afterRowId = 0;
    while (true) {
      const rows = (await queryAttachmentMaintenance(
        `SELECT rowid AS rowId, ${column} AS contentJson
         FROM ${table}
         WHERE rowid > ? AND (${column} LIKE '%__liteMediaRef%'
           OR ${column} LIKE '%attachments/blobs/%')
         ORDER BY rowid LIMIT 500`,
        [afterRowId],
      )) as Array<{ rowId?: unknown; contentJson?: unknown }> | undefined;
      if (!rows?.length) break;
      for (const row of rows) {
        if (typeof row.contentJson !== "string") {
          throw new Error(`Invalid media payload in ${table}`);
        }
        for (const hash of mediaRefHashes(JSON.parse(row.contentJson))) {
          hashes.add(hash);
        }
      }
      afterRowId = Number(rows[rows.length - 1].rowId);
      if (!Number.isInteger(afterRowId) || afterRowId <= 0) {
        throw new Error(`Invalid row ID in ${table}`);
      }
    }
  }
  return hashes;
}

/** Keep blobs named by persisted messages even if a ref refresh used stale UI data. */
async function loadPersistedMessageFileHashes(): Promise<Set<string>> {
  const hashes = new Set<string>();
  const existing = (await queryAttachmentMaintenance(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${CONVERSATION_MESSAGE_TABLES.map(() => "?").join(", ")})`,
    [...CONVERSATION_MESSAGE_TABLES],
  )) as Array<{ name?: unknown }> | undefined;
  const tables = new Set(
    (existing || [])
      .map((row) => row.name)
      .filter((name): name is string => typeof name === "string"),
  );
  for (const table of CONVERSATION_MESSAGE_TABLES) {
    if (!tables.has(table)) continue;
    const modelColumn =
      table === "llm_for_zotero_chat_messages"
        ? ", model_attachments_json AS modelAttachmentsJson"
        : "";
    /** Skip message rows without any stored file metadata. */
    const named = (column: string) =>
      `(${column} IS NOT NULL AND ${column} <> '' AND ${column} <> '[]')`;
    const modelCondition =
      table === "llm_for_zotero_chat_messages"
        ? ` OR ${named("model_attachments_json")}`
        : "";
    let afterId = 0;
    while (true) {
      const rows = (await queryAttachmentMaintenance(
        `SELECT id, screenshot_images AS screenshotImagesJson,
                attachments_json AS attachmentsJson,
                generated_images_json AS generatedImagesJson${modelColumn}
         FROM ${table}
         WHERE id > ? AND (${named("screenshot_images")}
           OR ${named("attachments_json")}
           OR ${named("generated_images_json")}${modelCondition})
         ORDER BY id LIMIT 500`,
        [afterId],
      )) as Array<Record<string, unknown>> | undefined;
      if (!rows?.length) break;
      for (const hash of messageFileHashes(
        readStoredMessageFilesJson(rows).map(parseStoredFileLists),
      ))
        hashes.add(hash);
      afterId = Number(rows[rows.length - 1].id);
      if (!Number.isInteger(afterId) || afterId <= 0) {
        throw new Error(`Invalid message row ID in ${table}`);
      }
    }
  }
  return hashes;
}

/**
 * Remove only unowned files older than minAgeMs from the current store.
 * Keep a mismatched catalog entry for repair rather than deleting an external file.
 */
export async function collectAndDeleteUnreferencedBlobs(
  minAgeMs: number,
): Promise<void> {
  await withAttachmentMutationLock(async () => {
    await ensureAttachmentRefTables();
    const minAge = Number.isFinite(minAgeMs)
      ? Math.max(0, Math.floor(minAgeMs))
      : ATTACHMENT_GC_MIN_AGE_MS;
    const cutoff = Date.now() - minAge;
    const rows = (await queryAttachmentMaintenance(
      `SELECT b.hash AS hash, b.path AS path
       FROM ${ATTACHMENT_BLOBS_TABLE} b
       LEFT JOIN ${ATTACHMENT_REFS_TABLE} r
         ON r.blob_hash = b.hash
       WHERE r.blob_hash IS NULL
         AND b.created_at <= ?`,
      [cutoff],
    )) as Array<{ hash?: unknown; path?: unknown }> | undefined;
    if (!rows?.length) return;
    // A message the length limit trimmed is kept aside, not in its chat's
    // rows, so its files have no reference; it still belongs to the chat
    // (sync sends it on), and so do they.
    const keptByCopies = new Set(
      messageFileHashes(
        await loadAllKeptMessageCopies<MessageWithStoredFiles>(),
      ),
    );
    for (const hash of await loadPersistedMessageFileHashes()) {
      keptByCopies.add(hash);
    }
    for (const hash of await loadPersistedAgentMediaHashes()) {
      keptByCopies.add(hash);
    }

    for (const row of rows) {
      const hash =
        typeof row.hash === "string" && /^[a-f0-9]{64}$/i.test(row.hash.trim())
          ? row.hash.trim().toLowerCase()
          : "";
      if (!hash || keptByCopies.has(hash)) continue;
      const path = typeof row.path === "string" ? row.path.trim() : "";
      if (extractManagedBlobHash(path) !== hash) {
        appLogger.warn("Lite: refusing to clean an invalid attachment path");
        continue;
      }
      if (path) {
        try {
          await removeAttachmentFile(path);
        } catch (err) {
          appLogger.warn(
            "LLM: Failed to delete unreferenced attachment blob",
            err,
          );
          continue;
        }
      }
      await queryAttachmentMaintenance(
        `DELETE FROM ${ATTACHMENT_BLOBS_TABLE}
         WHERE hash = ?
           AND NOT EXISTS (
             SELECT 1
             FROM ${ATTACHMENT_REFS_TABLE}
             WHERE blob_hash = ?
           )`,
        [hash, hash],
      );
    }
  });
}
