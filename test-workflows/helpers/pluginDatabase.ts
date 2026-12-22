import { config } from "../../package.json";

declare const Zotero: any;

/** Return the running plugin's private database, never Zotero's library DB. */
export function getTestPluginDb(): _ZoteroTypes.DB {
  const db = Zotero[config.addonInstance]?.api?.workflowTest?.getPluginDb?.();
  if (!db || db === Zotero.DB) {
    throw new Error("Workflow test private database is unavailable");
  }
  return db;
}
