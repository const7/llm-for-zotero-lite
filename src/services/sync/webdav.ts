/** Lite's only network boundary for data and MinerU sync. */
import {
  getZoteroPrefs,
  prefKey,
  readStringPref,
  writePref,
} from "../../utils/pluginPrefs";
import { MAX_CHAT_FILE_BYTES } from "../attachmentStorage";
import { sha256Hex } from "./syncPackage";

/** Narrow credential interface. No Zotero storage, initialization or library runner calls. */
type DavCredentials = {
  getPassword?: () => Promise<string>;
  password?: string;
  _parseDigestParams?: (header: string) => Record<string, string> | null;
  _computeDigestAuth?: (method: string, path: string) => string | null;
  _digestParams?: Record<string, string | number>;
};

type Folder = "devices" | "removed" | "blobs" | "mineru";
type Choice = "data" | "mineru";
type Location = { userId: number; username: string; root: string };
type Readiness =
  | { ready: true; userId: number }
  | { ready: false; reason: "not-signed-in" | "webdav" };
export type DavFile = { name: string; etag: string; size: number };
const SCOPE = "syncWebDavScope";
const activeRequests = new Set<AbortController>();
let generation = 0;
const XML =
  '<?xml version="1.0" encoding="utf-8"?><D:propfind xmlns:D="DAV:"><D:prop><D:resourcetype/><D:getetag/><D:getcontentlength/></D:prop></D:propfind>';

/** The remote resource changed between observation and conditional publication. */
export class WebDavConflict extends Error {
  /** Report conflicts without including server addresses or account details. */
  constructor() {
    super("WebDAV file changed during sync. Retry to merge the latest copy.");
  }
}

/** A previously approved WebDAV destination no longer matches this profile. */
export class WebDavAccountChanged extends Error {
  /** An account change needs a fresh opt-in, including for MinerU. */
  constructor() {
    super(
      "Zotero account or WebDAV settings changed. Confirm the new destination in Sync settings.",
    );
  }
}

/** Read the configured parent URL, never Zotero's automatically appended storage path. */
function location(): Location | null {
  const userId = Number(Zotero.Users?.getCurrentUserID?.());
  const scheme = Zotero.Prefs.get("sync.storage.scheme");
  const address = String(Zotero.Prefs.get("sync.storage.url") || "").trim();
  const username = String(Zotero.Prefs.get("sync.storage.username") || "");
  if (
    !Number.isSafeInteger(userId) ||
    userId <= 0 ||
    !username ||
    username.includes(":") ||
    !Zotero.Prefs.get("sync.storage.enabled") ||
    Zotero.Prefs.get("sync.storage.protocol") !== "webdav" ||
    (scheme !== "https" && scheme !== "http") ||
    !address ||
    /[\\?#\s]/.test(address) ||
    address.includes("://")
  )
    return null;
  try {
    const url = new URL(`${scheme}://${address}`);
    if (!url.hostname || url.username || url.password) return null;
    // Never send saved credentials in cleartext beyond this computer.
    if (
      url.protocol !== "https:" &&
      !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
    )
      return null;
    const root = `${url.href.replace(/\/+$/, "")}/llm-for-zotero-lite/`;
    return { userId, username, root };
  } catch {
    return null;
  }
}

/** Report configuration only. Opening settings must never request credentials or contact a server. */
export function getWebDavReadiness(): Readiness {
  if (!Zotero.Users?.getCurrentUserID?.())
    return { ready: false, reason: "not-signed-in" };
  const config = location();
  return config
    ? { ready: true, userId: config.userId }
    : { ready: false, reason: "webdav" };
}

/** Open Zotero's settings where the user manages the WebDAV connection. */
export function openZoteroSyncSettings(): void {
  (
    Zotero.Utilities.Internal as unknown as {
      openPreferences: (pane: string) => void;
    }
  ).openPreferences("zotero-prefpane-sync");
}

/** Require an explicit destination choice. Old library-sync flags grant no WebDAV access. */
export function isWebDavEnabled(): boolean {
  return (
    getZoteroPrefs()?.get?.(prefKey("syncEnabled"), true) === true &&
    Boolean(readStringPref(SCOPE))
  );
}

/** Cancel active transfers and invalidate older sessions, even across a quick off/on toggle. */
export function cancelWebDavRequests(): void {
  generation++;
  for (const controller of activeRequests) controller.abort();
  activeRequests.clear();
}

/** Return the account's non-secret binding, never the WebDAV URL, login or password. */
async function binding(config: Location): Promise<string> {
  return sha256Hex(
    new TextEncoder().encode(
      JSON.stringify([config.userId, config.root, config.username]),
    ),
  );
}

/** Validate and remember a user-approved destination. No transfers start before this action. */
export async function authorizeWebDav(
  switchAccount = false,
  choice: Choice = "data",
): Promise<boolean> {
  const config = location();
  if (!config)
    throw new Error(
      "Sign in to Zotero and configure HTTPS WebDAV in Zotero Sync settings.",
    );
  const token = generation;
  const next = await binding(config);
  const previous = readStringPref(SCOPE);
  if (previous && previous !== next && !switchAccount)
    throw new WebDavAccountChanged();
  const store = new WebDavStore(config, token, null, next);
  await store.connect();
  await store.list(choice === "data" ? "devices" : "mineru");
  store.assertActive();
  writePref(SCOPE, next);
  return previous !== next;
}

/** Open a short-lived, choice-bound session. Never fall back to library sync. */
export async function openWebDav(kind: Choice): Promise<WebDavStore> {
  if (!isWebDavEnabled()) throw new Error("Lite WebDAV sync is off.");
  const config = location();
  if (!config)
    throw new Error(
      "Sign in to Zotero and configure HTTPS WebDAV in Zotero Sync settings.",
    );
  const token = generation;
  const scope = await binding(config);
  if (scope !== readStringPref(SCOPE)) throw new WebDavAccountChanged();
  const store = new WebDavStore(config, token, kind, scope);
  await store.connect();
  return store;
}

/** A single safe filename, without any directory, escaping or URL syntax. */
function safeName(name: string): boolean {
  return (
    /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,220}$/.test(name) && !name.includes("..")
  );
}

/** Use strong ETags for mutations. A missing validator must never mean unconditional overwrite. */
function validator(value: string): string {
  if (!/^"[^"\r\n]*"$/.test(value))
    throw new Error(
      "The WebDAV server must supply strong ETags to change Lite files.",
    );
  return value;
}

/** Extract successful DAV properties, rejecting incomplete listings and untrusted paths. */
export function parseDavList(
  xml: string,
  folderUrl: string,
): Map<string, DavFile> {
  if (/<!DOCTYPE/i.test(xml))
    throw new Error("Invalid WebDAV directory listing.");
  const Parser =
    globalThis.DOMParser ??
    (Zotero.getMainWindow() as unknown as typeof globalThis).DOMParser;
  const root = new Parser().parseFromString(
    xml,
    "application/xml",
  ).documentElement;
  if (root.localName !== "multistatus" || root.namespaceURI !== "DAV:")
    throw new Error("WebDAV did not return a directory listing.");
  const dir = new URL(folderUrl);
  const files = new Map<string, DavFile>();
  let foundRoot = false;
  for (const row of Array.from(
    root.getElementsByTagNameNS("DAV:", "response"),
  )) {
    const href = row
      .getElementsByTagNameNS("DAV:", "href")[0]
      ?.textContent?.trim();
    if (!href) throw new Error("Invalid WebDAV directory entry.");
    let url: URL;
    try {
      url = new URL(href, dir);
    } catch {
      throw new Error("Invalid WebDAV entry address.");
    }
    if (
      url.origin !== dir.origin ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      continue;
    let path: string;
    let base: string;
    try {
      path = decodeURIComponent(url.pathname);
      base = decodeURIComponent(dir.pathname);
    } catch {
      throw new Error("Invalid WebDAV entry name.");
    }
    const props = Array.from(
      row.getElementsByTagNameNS("DAV:", "propstat"),
    ).filter((entry) =>
      /\s200\b/.test(
        entry.getElementsByTagNameNS("DAV:", "status")[0]?.textContent || "",
      ),
    );
    if (path === base || path + "/" === base) {
      foundRoot = props.some(
        (p) => p.getElementsByTagNameNS("DAV:", "collection").length > 0,
      );
      continue;
    }
    if (!path.startsWith(base)) continue;
    const name = path.slice(base.length);
    if (!safeName(name)) continue;
    if (!props.length)
      throw new Error(
        "Some WebDAV files are inaccessible. Check folder permissions.",
      );
    if (
      props.some(
        (p) => p.getElementsByTagNameNS("DAV:", "collection").length > 0,
      )
    )
      continue;
    /** DAV servers can split successful properties across propstat blocks. */
    const property = (key: string) =>
      props
        .map((p) =>
          p.getElementsByTagNameNS("DAV:", key)[0]?.textContent?.trim(),
        )
        .find(Boolean);
    const etag = property("getetag") || "";
    const size = Number(property("getcontentlength") ?? -1);
    if (files.has(name))
      throw new Error("Duplicate entry in WebDAV directory.");
    files.set(name, { name, etag, size });
  }
  if (!foundRoot)
    throw new Error("WebDAV returned an incomplete directory listing.");
  return files;
}

const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;
const MAX_LIST_BYTES = 16 * 1024 * 1024;

/** Reject excessive responses before allocating a single large array. */
class DavSizeError extends Error {
  /** Avoid including any private URL in size errors. */
  constructor() {
    super("WebDAV response exceeds the Lite transfer size limit.");
  }
}

/** Bound the actual body even if a server omits the length or compresses its response. */
async function readResponse(
  response: Response,
  limit: number,
): Promise<Uint8Array> {
  const expected = Number(response.headers.get("Content-Length"));
  if (expected > limit) {
    await response.body?.cancel();
    throw new DavSizeError();
  }
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel();
        throw new DavSizeError();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

/** Scoped WebDAV client. Only fixed folders under this account can be accessed. */
export class WebDavStore {
  readonly userId: number;
  #authorization = "";
  #credentials?: DavCredentials;
  private readonly ready = new Set<string>();
  /** Keep credentials in this session only. The null choice is a user-initiated preflight. */
  constructor(
    private readonly config: Location,
    private readonly token: number,
    private readonly kind: Choice | null,
    private readonly scope: string,
  ) {
    this.userId = config.userId;
  }
  /** Stop on disable, account switch or changed connection settings, including during a transfer. */
  assertActive(): void {
    if (generation !== this.token)
      throw new Error("WebDAV sync was cancelled.");
    const current = location();
    if (
      !current ||
      current.userId !== this.userId ||
      current.username !== this.config.username ||
      current.root !== this.config.root
    )
      throw new WebDavAccountChanged();
    if (this.kind !== null) {
      if (!isWebDavEnabled() || this.scope !== readStringPref(SCOPE))
        throw new WebDavAccountChanged();
      const value = getZoteroPrefs()?.get?.(
        prefKey(this.kind === "data" ? "syncData" : "mineruSyncEnabled"),
        true,
      );
      if (this.kind === "mineru" ? value !== true : value === false)
        throw new Error("This WebDAV sync choice is off.");
    }
  }
  /** Read the saved secret via Zotero's credential manager without initializing its storage engine. */
  async connect(): Promise<void> {
    this.assertActive();
    let password: string;
    try {
      const Mode = (
        Zotero.Sync.Storage as unknown as {
          Mode: { WebDAV: new () => DavCredentials };
        }
      ).Mode.WebDAV;
      const account = (this.#credentials = new Mode());
      password = account.getPassword
        ? await account.getPassword()
        : account.password || "";
    } catch {
      throw new Error(
        "Unable to read the WebDAV password from Zotero. Check Zotero Sync settings.",
      );
    }
    if (!password)
      throw new Error("Save a WebDAV password in Zotero Sync settings.");
    this.assertActive();
    const bytes = new TextEncoder().encode(
      `${this.config.username}:${password}`,
    );
    this.#authorization = "Basic " + btoa(String.fromCharCode(...bytes));
  }
  /** Delegate a supported Digest challenge to Zotero, with this Lite URL as the request target. */
  private async acceptChallenge(challenge: string): Promise<boolean> {
    const auth = this.#credentials;
    const start = challenge.search(/\bDigest\s/i);
    if (start < 0 || !auth?._parseDigestParams || !auth._computeDigestAuth)
      return false;
    const header = challenge.slice(start);
    const params = auth._parseDigestParams(header);
    if (
      !params ||
      !/^md5(-sess)?$/i.test(
        header.match(/algorithm="?([\w-]+)/i)?.[1] || "MD5",
      )
    )
      return false;
    if (params.qop && !params.qop.split(",").some((q) => q.trim() === "auth"))
      return false;
    const password = auth.getPassword
      ? await auth.getPassword()
      : auth.password;
    if (!password) return false;
    auth._digestParams = {
      realm: params.realm,
      nonce: params.nonce,
      nc: 0,
      username: this.config.username,
      password,
      ...(params.qop ? { qop: "auth" } : {}),
      ...(params.opaque ? { opaque: params.opaque } : {}),
      ...(params.algorithm
        ? { algorithm: header.match(/algorithm="?([\w-]+)/i)?.[1] || "MD5" }
        : {}),
    };
    this.assertActive();
    return true;
  }

  /** Execute an authenticated request and consume its body before releasing cancellation controls. */
  private async request(
    method: string,
    url: string,
    statuses: number[],
    headers: Record<string, string> = {},
    body?: string | Uint8Array,
    limit = MAX_ARCHIVE_BYTES,
  ): Promise<{ status: number; etag: string; bytes: Uint8Array }> {
    this.assertActive();
    const controller = new AbortController();
    activeRequests.add(controller);
    const timer = setTimeout(() => controller.abort(), 120000);
    try {
      const fetchFn = ztoolkit.getGlobal("fetch") as typeof fetch;
      let response: Response;
      let bytes: Uint8Array;
      try {
        /** Compute Digest anew per request. Never use a server-returned URL. */
        const send = () => {
          const digest =
            this.#credentials?._digestParams &&
            this.#credentials._computeDigestAuth?.(
              method,
              new URL(url).pathname,
            );
          return fetchFn(url, {
            method,
            headers: {
              ...headers,
              Authorization: digest || this.#authorization,
            },
            body: body as BodyInit | undefined,
            redirect: "error",
            cache: "no-store",
            credentials: "omit",
            referrerPolicy: "no-referrer",
            signal: controller.signal,
          });
        };
        response = await send();
        if (
          response.status === 401 &&
          (await this.acceptChallenge(
            response.headers.get("WWW-Authenticate") || "",
          ))
        ) {
          await response.body?.cancel();
          response = await send();
        }
        if (
          statuses.includes(response.status) &&
          (method === "GET" || response.status === 207)
        ) {
          bytes = await readResponse(
            response,
            method === "PROPFIND" ? MAX_LIST_BYTES : limit,
          );
        } else {
          await response.body?.cancel();
          bytes = new Uint8Array();
        }
      } catch (error) {
        if (
          error instanceof DavSizeError ||
          error instanceof WebDavAccountChanged
        )
          throw error;
        throw new Error(
          "WebDAV request failed or timed out. Check your connection and the server address.",
        );
      }
      this.assertActive();
      if (response.status === 412) throw new WebDavConflict();
      if (!statuses.includes(response.status)) {
        const hint = [401, 403].includes(response.status)
          ? "Check the WebDAV password and folder permissions."
          : "Check the WebDAV connection and retry.";
        throw new Error(
          `WebDAV ${method} failed (HTTP ${response.status}). ${hint}`,
        );
      }
      return {
        status: response.status,
        etag: response.headers.get("ETag") || "",
        bytes,
      };
    } finally {
      clearTimeout(timer);
      activeRequests.delete(controller);
    }
  }
  /** Derive paths exclusively from fixed folders. Do not follow server-supplied hrefs. */
  private async directory(folder: Folder): Promise<string> {
    if (!["devices", "removed", "blobs", "mineru"].includes(folder))
      throw new Error("Invalid WebDAV folder.");
    if (this.kind && (this.kind === "mineru") !== (folder === "mineru"))
      throw new Error("WebDAV folder outside this sync choice.");
    const root = this.config.root;
    const account = `${root}user-${this.userId}/`;
    const target = `${account}${folder}/`;
    for (const path of [root, account, target]) {
      if (this.ready.has(path)) continue;
      const check = await this.request(
        "PROPFIND",
        path,
        [207, 404],
        { Depth: "0", "Content-Type": "application/xml" },
        XML,
      );
      if (check.status === 404) {
        const created = await this.request("MKCOL", path, [201, 405]);
        if (created.status === 405) {
          const retry = await this.request(
            "PROPFIND",
            path,
            [207],
            { Depth: "0", "Content-Type": "application/xml" },
            XML,
          );
          parseDavList(new TextDecoder().decode(retry.bytes), path);
        }
      } else parseDavList(new TextDecoder().decode(check.bytes), path);
      this.ready.add(path);
    }
    return target;
  }
  /** List only direct files in one of Lite's account folders. */
  async list(folder: Folder): Promise<Map<string, DavFile>> {
    const path = await this.directory(folder);
    const result = await this.request(
      "PROPFIND",
      path,
      [207],
      { Depth: "1", "Content-Type": "application/xml" },
      XML,
    );
    return parseDavList(new TextDecoder().decode(result.bytes), path);
  }
  /** Resolve an object inside a known folder and reject path traversal. */
  private async objectUrl(folder: Folder, name: string): Promise<string> {
    if (!safeName(name)) throw new Error("Invalid WebDAV filename.");
    return (await this.directory(folder)) + name;
  }
  /** Download the observed version, failing on concurrent replacement. */
  async get(folder: Folder, name: string, etag?: string): Promise<Uint8Array> {
    return (
      await this.request(
        "GET",
        await this.objectUrl(folder, name),
        [200],
        etag ? { "If-Match": validator(etag) } : {},
        undefined,
        folder === "blobs" ? MAX_CHAT_FILE_BYTES : MAX_ARCHIVE_BYTES,
      )
    ).bytes;
  }
  /** Create or replace exactly one version. Servers omitting the PUT ETag are verified by reading back. */
  async put(
    folder: Folder,
    name: string,
    bytes: Uint8Array,
    expectedEtag: string | null,
  ): Promise<string> {
    if (
      bytes.length >
      (folder === "blobs" ? MAX_CHAT_FILE_BYTES : MAX_ARCHIVE_BYTES)
    )
      throw new DavSizeError();
    const path = await this.objectUrl(folder, name);
    const conditional: Record<string, string> =
      expectedEtag === null
        ? { "If-None-Match": "*" }
        : { "If-Match": validator(expectedEtag) };
    const result = await this.request(
      "PUT",
      path,
      [200, 201, 204],
      { ...conditional, "Content-Type": "application/octet-stream" },
      bytes,
    );
    if (result.etag) return validator(result.etag);
    const read = await this.request(
      "GET",
      path,
      [200],
      {},
      undefined,
      bytes.length,
    );
    if ((await sha256Hex(read.bytes)) !== (await sha256Hex(bytes)))
      throw new WebDavConflict();
    return validator(read.etag);
  }
  /** Delete only the listed version of a specific file, never a folder. */
  async remove(folder: Folder, name: string, etag: string): Promise<void> {
    await this.request(
      "DELETE",
      await this.objectUrl(folder, name),
      [200, 204, 404],
      { "If-Match": validator(etag) },
    );
  }
}
