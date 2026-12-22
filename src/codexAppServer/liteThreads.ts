/** Idle Codex threads belong to one local process, never to the conversation catalog. */
import type { CodexAppServerProcess } from "../utils/codexAppServerProcess";
import { recordOrEmpty } from "../core/values";
import { t } from "../utils/i18n";
import { computeSHA256Hex } from "../services/attachmentStorage";
import { isConversationWriteGenerationCurrent } from "../shared/conversationWriteFence";

type LocalThread = {
  proc: CodexAppServerProcess;
  threadId: string;
  conversationKey: number;
  instanceID?: string;
  generation: number;
  bindings: string;
};

const idle = new Map<number, LocalThread>();
const watched = new WeakSet<CodexAppServerProcess>();
const MAX_IDLE_THREADS = 16;

/** Compare the thread's immutable configuration without caching scoped MCP credentials. */
export function localCodexBindingDigest(
  ...settings: unknown[]
): Promise<string> {
  return computeSHA256Hex(new TextEncoder().encode(JSON.stringify(settings)));
}

/** Require explicit in-memory storage before injecting history or starting a turn. */
export function assertTemporaryThread(result: unknown): void {
  const thread = recordOrEmpty(recordOrEmpty(result).thread);
  if (thread.ephemeral !== true || thread.path != null) {
    throw new Error(
      t(
        "Codex did not confirm a temporary thread. Update Codex before sending.",
      ),
    );
  }
}

/** Drop a subscription without archiving a thread or starting a replacement process. */
export function releaseTemporaryThread(
  proc: CodexAppServerProcess,
  threadId: string,
): void {
  if (proc.isClosed()) return;
  // A cleanup timeout must not interrupt other chats on this process
  void proc
    .sendRequest("thread/unsubscribe", { threadId }, undefined, {
      failProcessOnTimeout: false,
    })
    .catch(() => {
      // No saved thread to repair. Process exit frees any remaining subscription
    });
}

/** Forget an idle thread on retry, sync, deletion or a change of storage mode. */
export function forgetLocalCodexThread(
  conversationKey: number,
  instanceID?: string,
): void {
  const old = idle.get(conversationKey);
  if (!old || (instanceID && old.instanceID && old.instanceID !== instanceID))
    return;
  idle.delete(conversationKey);
  releaseTemporaryThread(old.proc, old.threadId);
}

/** Return only a live thread for the current conversation generation. */
export function localCodexThreadId(
  conversationKey: number,
): string | undefined {
  const entry = idle.get(conversationKey);
  if (!entry) return;
  if (
    entry.proc.isClosed() ||
    !isConversationWriteGenerationCurrent(conversationKey, entry.generation)
  ) {
    forgetLocalCodexThread(conversationKey);
    return;
  }
  return entry.threadId;
}

/**
 * Check out the previous turn's thread only if this process still holds it
 * with the same context and permission bindings. Use the saved-thread missing
 * predicate to distinguish eviction from a transient or ambiguous error.
 * Throw on a failed verification without submitting the next turn.
 */
export async function takeLocalCodexThread(
  request: Omit<LocalThread, "threadId">,
  isMissing: (error: unknown, threadId: string) => boolean,
): Promise<string | undefined> {
  const old = idle.get(request.conversationKey);
  if (!old) return;
  idle.delete(request.conversationKey);
  if (
    old.proc !== request.proc ||
    old.generation !== request.generation ||
    old.instanceID !== request.instanceID ||
    old.bindings !== request.bindings
  ) {
    releaseTemporaryThread(old.proc, old.threadId);
    return;
  }
  // Ephemeral threads have no rollout for thread/resume
  try {
    const response = await old.proc.sendRequest(
      "thread/read",
      { threadId: old.threadId, includeTurns: false },
      undefined,
      { failProcessOnTimeout: false },
    );
    const thread = recordOrEmpty(recordOrEmpty(response).thread);
    assertTemporaryThread(response);
    const status = recordOrEmpty(thread.status).type;
    if (thread.id === old.threadId && status === "idle") return old.threadId;
    if (thread.id !== old.threadId || status !== "notLoaded") {
      throw new Error(
        t("Codex could not verify the previous turn. Try again."),
      );
    }
  } catch (error) {
    if (!isMissing(error, old.threadId)) {
      releaseTemporaryThread(old.proc, old.threadId);
      throw error;
    }
  }
  // Replay only if the thread is known to be gone
  releaseTemporaryThread(old.proc, old.threadId);
}

/** Cache a completed turn until the next send. Bound idle processes' retained history. */
export function keepLocalCodexThread(entry: LocalThread): void {
  const { proc, conversationKey, generation } = entry;
  if (
    proc.isClosed() ||
    !isConversationWriteGenerationCurrent(conversationKey, generation)
  ) {
    releaseTemporaryThread(proc, entry.threadId);
    return;
  }
  if (!watched.has(proc)) {
    watched.add(proc);
    /** Remove only entries owned by this exact process. */
    const forgetProcess = () => {
      for (const [key, cached] of idle)
        if (cached.proc === proc) idle.delete(key);
    };
    proc.onClose(forgetProcess);
  }
  forgetLocalCodexThread(conversationKey);
  idle.set(conversationKey, entry);
  if (idle.size > MAX_IDLE_THREADS)
    forgetLocalCodexThread(idle.keys().next().value!);
}
