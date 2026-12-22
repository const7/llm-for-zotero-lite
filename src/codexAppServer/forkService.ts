import {
  archiveCodexAppServerThread,
  forkCodexAppServerThreadWithRecord,
} from "./nativeClient";
import { isCodexLocalHistoryOnly } from "./prefs";

export type CodexAppServerForkService = {
  /** Whether a local transcript fork should also create a saved Codex thread. */
  canForkThread: () => boolean;
  /** The fork's thread and the permission record its conversation stores. */
  forkThread: typeof forkCodexAppServerThreadWithRecord;
  archiveThread: typeof archiveCodexAppServerThread;
};

export const codexAppServerForkService: CodexAppServerForkService = {
  /** Temporary conversations fork by copying Lite messages alone. */
  canForkThread: () => !isCodexLocalHistoryOnly(),
  forkThread: forkCodexAppServerThreadWithRecord,
  archiveThread: archiveCodexAppServerThread,
};
