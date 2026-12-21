import { name } from "../../package.json";
import { isAbsoluteLocalPath, joinLocalPath } from "./localPath";

/** Resolve a fixed Lite filename under the current library's data directory. */
export function privateStoragePath(...parts: string[]): string {
  const dataDir = Zotero.DataDirectory?.dir;
  if (!isAbsoluteLocalPath(dataDir))
    throw new Error("Expected an absolute Zotero data directory");
  return joinLocalPath(dataDir, name, ...parts);
}
