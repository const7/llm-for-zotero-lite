/** Private staging for the upstream sync ZIP and attachment workers. */
import { ensureDir, getIOUtils } from "../../utils/geckoFs";
import { privateStoragePath } from "../../utils/privateStoragePath";

/**
 * Supply a fresh path in Lite storage and remove its contents on success or error.
 * The callback must finish all file operations before resolving.
 */
export async function withTransferFile<T>(
  work: (path: string) => Promise<T>,
): Promise<T> {
  const folder = privateStoragePath("sync-staging");
  const io = getIOUtils();
  if (!io?.remove || !(await ensureDir(folder)))
    throw new Error("Lite sync staging is unavailable.");
  const path = PathUtils.join(folder, crypto.randomUUID() + ".tmp");
  try {
    return await work(path);
  } finally {
    await io.remove(path, { ignoreAbsent: true });
    await io.remove(`${path}.part`, { ignoreAbsent: true });
  }
}
