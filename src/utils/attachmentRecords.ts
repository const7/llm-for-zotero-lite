import {
  toRelativeAttachmentPath,
  resolveAttachmentPath,
} from "./liteAttachmentPaths";
import { CONVERSATION_MESSAGE_TABLES } from "../shared/conversationStore/storeTables";

// External paths can name user files above the upstream adoption size limit.
const MANAGED =
  /(?:^|[/\\]llm-for-zotero-lite[/\\])attachments[/\\]blobs[/\\]/i;

/** Use a portable path for files owned by Lite. Leave external links untouched. */
export function encodeMediaPath(path: string, hash?: string): string {
  return MANAGED.test(path) ? toRelativeAttachmentPath(path, hash) : path;
}

/** Rebase a Lite-relative or old absolute blob path onto the current root. */
export function decodeMediaPath(path: string, hash?: string): string {
  return MANAGED.test(path) ? resolveAttachmentPath(path, hash) : path;
}

/** Convert only named file fields. Preserve the user's text and external paths verbatim. */
function relocateJson(json: string): string {
  let changed = false;
  const encoded = JSON.stringify(
    JSON.parse(json),
    function relocateField(key, value) {
      if (
        (key === "path" || key === "storedPath") &&
        typeof value === "string"
      ) {
        const path = encodeMediaPath(value, this.contentHash);
        if (path !== value) changed = true;
        return path;
      }
      return value;
    },
  );
  return changed ? encoded : json;
}

/**
 * Rebase v2 message fields in the caller's upgrade transaction. Early imports
 * may lack model inputs and runtime stores. Page by rowid to bound memory.
 */
export async function migrateMessagePaths(db: _ZoteroTypes.DB): Promise<void> {
  const fields: [string, string[]][] = CONVERSATION_MESSAGE_TABLES.map(
    (table) => [
      table,
      ["attachments_json", "model_attachments_json", "generated_images_json"],
    ],
  );
  fields.push(
    ["llm_for_zotero_message_removals", ["stored_json"]],
    ["llm_for_zotero_agent_run_events", ["payload_json"]],
    ["llm_for_zotero_agent_tool_result_handles", ["content_json"]],
  );
  for (const [table, columns] of fields) {
    const details = await db.queryAsync(`PRAGMA table_info(${table})`);
    for (const column of columns) {
      if (!details?.some((row) => row.name === column)) continue;
      let cursor = 0;
      while (true) {
        const rows = await db.queryAsync(
          `SELECT rowid AS recordID, ${column} AS payload FROM ${table}
           WHERE rowid > ? AND ${column} LIKE '%llm-for-zotero-lite%'
           ORDER BY rowid LIMIT 100`,
          [cursor],
        );
        if (!rows?.length) break;
        for (const row of rows) {
          const encoded = relocateJson(row.payload);
          if (encoded !== row.payload) {
            await db.queryAsync(
              `UPDATE ${table} SET ${column} = ? WHERE rowid = ?`,
              [encoded, row.recordID],
            );
          }
          cursor = row.recordID;
        }
      }
    }
  }
}
