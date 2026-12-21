/**
 * When sync cycles run.
 *
 * - Periodically check Lite's private WebDAV directory for remote changes.
 * - After a local change (a setting, a memory file): wait a couple of
 *   minutes, so a burst of changes becomes one write.
 * - Every ten minutes, for changes nothing announces (skill files edited on
 *   disk).
 */
import { config } from "../../../package.json";
import { subscribeConversationCatalogChanges } from "../../core/conversations/conversationCatalogEvents";
import { appLogger } from "../../core/logging";
import { onMemoryChanged } from "../../utils/memoryFiles";
import { RUNTIME_CONVERSATION_SYSTEM_DESCRIPTORS } from "../../core/conversations/conversationSystems";
import { PREF_SYNC_CLASSES } from "./prefClassification";
import {
  cancelScheduledSync,
  isSyncDataEnabled,
  isSyncEnabled,
  recordPrefChange,
  scheduleSync,
} from "./syncEngine";
import { stopSyncWorker } from "./syncWorkerClient";
import { cancelWebDavRequests } from "./webdav";

const LOCAL_CHANGE_DELAY_MS = 2 * 60 * 1000;
const PERIODIC_MS = 10 * 60 * 1000;
const STARTUP_DELAY_MS = 30 * 1000;
/** Runtime switches: per computer, but the user's choice travels as a wish. */
const RUNTIME_ENABLE_PREFS: ReadonlySet<string> = new Set(
  Object.values(RUNTIME_CONVERSATION_SYSTEM_DESCRIPTORS).map(
    (descriptor) => descriptor.enablePref,
  ),
);

declare const Services: {
  prefs: {
    addObserver(branch: string, observer: object): void;
    removeObserver(branch: string, observer: object): void;
  };
};

/** Starts watching; returns the function that stops it. */
export function startSyncService(): () => void {
  const stops: Array<() => void> = [stopSyncWorker, cancelWebDavRequests];

  // Changing the destination invalidates active sessions immediately.
  const webdavObserver = {
    /** Abort only for credentials, account or server changes. */
    observe(_subject: unknown, _topic: string, key: string) {
      if (
        /^extensions\.zotero\.sync\.(storage\.(url|username|scheme|enabled|protocol)|server\.username)$/.test(
          key,
        )
      ) {
        cancelWebDavRequests();
        scheduleSync("WebDAV settings changed", 1000);
      }
    },
  };
  const serverBranch = "extensions.zotero.sync.";
  Services.prefs.addObserver(serverBranch, webdavObserver);
  stops.push(() => Services.prefs.removeObserver(serverBranch, webdavObserver));

  const prefObserver = {
    /** Schedule one cycle for changes that the user may share. */
    observe(_subject: unknown, _topic: string, data: string) {
      const name = data.slice(config.prefsPrefix.length + 1);
      const cls = PREF_SYNC_CLASSES[name];
      if (name === "syncIncludeApiKeys" || name === "syncData") return;
      if (
        cls === "synced" ||
        cls === "secret" ||
        RUNTIME_ENABLE_PREFS.has(name)
      ) {
        recordPrefChange(name, Date.now());
        scheduleSync("a setting changed", LOCAL_CHANGE_DELAY_MS);
      }
    },
  };
  Services.prefs.addObserver(`${config.prefsPrefix}.`, prefObserver);
  stops.push(() =>
    Services.prefs.removeObserver(`${config.prefsPrefix}.`, prefObserver),
  );

  // Chats: new turns, renames and deletions. A cycle that finds nothing new
  // (the echo of its own import) writes nothing.
  stops.push(
    subscribeConversationCatalogChanges(() =>
      scheduleSync("a chat changed", LOCAL_CHANGE_DELAY_MS),
    ),
  );

  stops.push(
    onMemoryChanged(() =>
      scheduleSync("a memory file changed", LOCAL_CHANGE_DELAY_MS),
    ),
  );

  const periodic = setInterval(
    () => scheduleSync("periodic check", 0),
    PERIODIC_MS,
  );
  stops.push(() => clearInterval(periodic));

  if (isSyncEnabled() && isSyncDataEnabled()) {
    scheduleSync("startup", STARTUP_DELAY_MS);
  }
  appLogger.info("LLM sync: watching for changes");

  return () => {
    cancelScheduledSync();
    for (const stop of stops.splice(0)) {
      try {
        stop();
      } catch (err) {
        appLogger.warn("LLM sync: stop step failed", err);
      }
    }
  };
}
