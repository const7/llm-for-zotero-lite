import { getZoteroPrefs, prefKey, readStringPref } from "./pluginPrefs";

export const WEB_DAV_SCOPE_PREF = "syncWebDavScope";

/** Require an explicit destination choice. Old library-sync flags grant no WebDAV access. */
export function isWebDavEnabled(): boolean {
  return (
    getZoteroPrefs()?.get?.(prefKey("syncEnabled"), true) === true &&
    Boolean(readStringPref(WEB_DAV_SCOPE_PREF))
  );
}
