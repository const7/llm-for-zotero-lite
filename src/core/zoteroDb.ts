/** Storage for the plugin's own tables. The host database is never a fallback. */
let connection: _ZoteroTypes.DB | null = null;

/** The SQL operations used by shared stores. */
export type ZoteroDb = {
  queryAsync: (
    sql: string,
    params?: unknown[],
    options?: { debug?: boolean },
  ) => Promise<unknown>;
  executeTransaction: <T>(task: () => Promise<T>) => Promise<T>;
};

/**
 * Bind the verified private connection for this plugin instance.
 * Only the lifecycle owner and isolated test harnesses install a connection.
 */
export function setPluginDatabase(db: _ZoteroTypes.DB | null): void {
  if (
    db &&
    db ===
      (globalThis as typeof globalThis & { Zotero?: { DB?: unknown } }).Zotero
        ?.DB
  ) {
    throw new Error("Cannot use Zotero's library database for plugin storage");
  }
  if (db && connection && db !== connection) {
    throw new Error("Private storage is already open");
  }
  connection = db;
}

/** Return this instance's private connection or stop before running any SQL. */
export function getPluginDb(): _ZoteroTypes.DB {
  if (!connection) throw new Error("Private plugin database is not open");
  return connection;
}

/** Upstream's optional store API, backed only by the private connection. */
export function getZoteroDb(): ZoteroDb | null {
  return connection as unknown as ZoteroDb | null;
}

/** Whether the database has a table of this name. */
export async function tableExists(
  db: ZoteroDb,
  tableName: string,
): Promise<boolean> {
  const rows = (await db.queryAsync?.(
    `SELECT name
     FROM sqlite_master
     WHERE type = 'table'
       AND name = ?
     LIMIT 1`,
    [tableName],
  )) as Array<{ name?: unknown }> | undefined;
  return Boolean(rows?.length);
}

/**
 * Whether an error from adding a column means the column is already there,
 * which a migration that may run twice treats as success.
 */
export function isAlreadyExistingColumnError(error: unknown): boolean {
  return /duplicate column|already exists/i.test(
    String(error instanceof Error ? error.message : error || ""),
  );
}
