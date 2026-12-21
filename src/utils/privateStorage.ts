import { config } from "../../package.json";
import { registerAppQuitBlocker } from "./appQuitBlocker";
import { privateStoragePath } from "./privateStoragePath";
import { migrateMessagePaths } from "./attachmentRecords";
export { privateStoragePath } from "./privateStoragePath";
import { setPluginDatabase } from "../core/zoteroDb";

const APPLICATION_ID = 1279874117;
const FORMAT_VERSION = 3;
const INITIALIZED = `${config.prefsPrefix}.fullStorageInitialized`;
const LEGACY_INITIALIZED = `${config.prefsPrefix}.privateStorageInitialized`;
const HISTORY = "full.sqlite";
let opening: Promise<_ZoteroTypes.DB> | undefined;
let closing: Promise<void> | undefined;
let removeBlocker: (() => void) | undefined;

/** Refuse redirected files, including dangling links and SQLite sidecars. */
function rejectLink(path: string): void {
  try {
    if (Zotero.File.pathToFile(path).isSymlink()) {
      throw new Error("Linked Lite storage is unsupported");
    }
  } catch (error) {
    // nsIFile reports NS_ERROR_FILE_NOT_FOUND
    if ((error as { result?: number }).result !== 0x80520012) throw error;
  }
}

/** Verify a private path before SQLite opens it or an index reset removes it. */
export function checkDatabasePath(path: string): void {
  rejectLink(privateStoragePath());
  const exists = Zotero.File.pathToFile(path).exists();
  for (const suffix of ["", "-journal", "-wal", "-shm"]) {
    rejectLink(path + suffix);
    if (!exists && suffix && Zotero.File.pathToFile(path + suffix).exists()) {
      throw new Error("Missing Lite database with orphaned SQLite sidecars");
    }
  }
}

/** Open only the expected external file. Never close an unexpected host handle. */
export async function privateConnection(
  path: string,
): Promise<_ZoteroTypes.DB> {
  const filename = path.split(/[\\/]/).pop();
  if (
    !filename ||
    !/^[a-z0-9_-]+\.sqlite$/.test(filename) ||
    path !== privateStoragePath(filename)
  ) {
    throw new Error("Invalid Lite database path");
  }
  checkDatabasePath(path);
  const db = new Zotero.DBConnection(path);
  if (db === Zotero.DB) throw new Error("Unexpected library connection");
  if (db.path !== path) {
    await db.closeDatabase(true);
    throw new Error("Expected a dedicated Lite database connection");
  }
  return db;
}

/**
 * Stamp a new file once. Verify both header fields before any store migration.
 * Existing files, including empty or newer files, are never adopted by guessing.
 */
async function verifyHistory(
  db: _ZoteroTypes.DB,
  exists: boolean,
): Promise<void> {
  const rows = await db.queryAsync(
    "SELECT name FROM sqlite_master WHERE type = 'table'",
  );
  if (
    !rows ||
    rows.some((row) => ["items", "libraries", "settings"].includes(row.name))
  ) {
    throw new Error("Unexpected database in the Lite storage directory");
  }
  if (!exists && !rows.length) {
    await db.executeTransaction(async () => {
      await db.queryAsync(`PRAGMA application_id = ${APPLICATION_ID}`);
      await db.queryAsync(`PRAGMA user_version = ${FORMAT_VERSION}`);
    });
  }
  const id = await db.queryAsync("PRAGMA application_id");
  const version = await db.queryAsync("PRAGMA user_version");
  if (
    id?.[0]?.application_id !== APPLICATION_ID ||
    ![2, FORMAT_VERSION].includes(version?.[0]?.user_version)
  ) {
    throw new Error("Invalid or unsupported Lite database");
  }
  if (
    exists &&
    !rows.some((row) => row.name === "llm_for_zotero_chat_messages")
  ) {
    throw new Error("Restore the incomplete Lite database from backup");
  }
  if (version?.[0]?.user_version === 2) {
    await db.executeTransaction(async () => {
      await migrateMessagePaths(db);
      await db.queryAsync(`PRAGMA user_version = ${FORMAT_VERSION}`);
    });
  }
}

/** Prepare storage before any UI, watcher or conversation store can use it. */
async function connect(): Promise<_ZoteroTypes.DB> {
  const root = privateStoragePath();
  const path = privateStoragePath(HISTORY);
  rejectLink(root);
  const exists = Zotero.File.pathToFile(path).exists();
  if (!exists) {
    if (Zotero.Prefs.get(INITIALIZED, true))
      throw new Error("Missing full.sqlite. Restore your Lite backup.");
    if (
      Zotero.File.pathToFile(privateStoragePath("history.sqlite")).exists() ||
      Zotero.Prefs.get(LEGACY_INITIALIZED, true)
    ) {
      throw new Error(
        "Lite 1.2 history detected. 请先按 LITE.md 的说明用 scripts/import-lite-history.py 转换历史副本。",
      );
    }
  }
  await Zotero.File.createDirectoryIfMissingAsync(root, { unixMode: 0o700 });
  const db = await privateConnection(path);
  try {
    await verifyHistory(db, exists);
    setPluginDatabase(db);
    return db;
  } catch (error) {
    await db.closeDatabase(true);
    throw error;
  }
}

/** Share one connection during startup, including the application quit path. */
export async function openPrivateStorage(): Promise<void> {
  if (closing) throw new Error("Lite storage is closing");
  if (!opening) {
    removeBlocker = registerAppQuitBlocker(
      "LLM for Zotero Lite database",
      closePrivateStorage,
    );
    opening = connect();
  }
  try {
    await opening;
  } catch (error) {
    await closePrivateStorage();
    throw error;
  }
}

/** Record a completed startup so missing data cannot look like a first run. */
export function markPrivateStorageReady(): void {
  if (!Zotero.Prefs.get(INITIALIZED, true))
    Zotero.Prefs.set(INITIALIZED, true, true);
}

/** Unbind the stores before closing the handle, even during interrupted startup. */
export function closePrivateStorage(): Promise<void> {
  if (closing) return closing;
  if (!opening) return Promise.resolve();
  removeBlocker?.();
  removeBlocker = undefined;
  closing = opening
    .catch(() => undefined)
    .then(async (db) => {
      if (!db) return;
      setPluginDatabase(null);
      await db.closeDatabase(true);
    })
    .finally(() => {
      opening = undefined;
      closing = undefined;
    });
  return closing;
}
