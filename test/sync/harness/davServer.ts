/** Isolated DAV endpoint. No request is forwarded to the network or to Zotero. */
import { createHash } from "node:crypto";

type FileVersion = { bytes: Uint8Array; etag: string };

/** Minimal DOM for the deterministic XML fixtures below, in Node without a browser. */
class DavElement {
  readonly namespaceURI = "DAV:";
  /** Wrap a single DAV XML element from the fixture. */
  constructor(
    readonly localName: string,
    private readonly content: string,
  ) {}
  /** Read a fixture's text, decoding XML entity references used by ETags. */
  get textContent(): string {
    return this.content.replace(/&quot;/g, '"').replace(/&amp;/g, "&");
  }
  /** Query matching descendants of this controlled XML fragment. */
  getElementsByTagNameNS(ns: string, name: string): DavElement[] {
    if (ns !== this.namespaceURI) return [];
    const pattern = new RegExp(`<D:${name}>([\\s\\S]*?)</D:${name}>`, "g");
    return Array.from(
      this.content.matchAll(pattern),
      (m) => new DavElement(name, m[1]),
    );
  }
}

/** Fixture-only parser for our limited DAV document grammar. */
class DavParser {
  /** Pass the generated DAV elements through the production listing checks. */
  parseFromString(xml: string) {
    if (
      !xml.startsWith('<D:multistatus xmlns:D="DAV:">') ||
      !xml.endsWith("</D:multistatus>")
    )
      throw new Error("Unexpected fixture");
    return { documentElement: new DavElement("multistatus", xml) };
  }
}

/** Strong validators independent of clock granularity. */
export function testEtag(bytes: Uint8Array): string {
  return '"' + createHash("sha256").update(bytes).digest("hex") + '"';
}

/** File-only in-memory endpoint shared by tests or backed by a per-worker directory. */
export class DavServer {
  readonly files = new Map<string, FileVersion>();
  readonly requests: string[] = [];
  readonly dirty = new Set<string>();
  readonly folders = new Set<string>();
  failNext = 0;
  password = "fixture-secret";
  failMethod = "";
  interruptAfterPut = false;
  /** Install only in a test process or worker with a stand-in Zotero. */
  install(): void {
    const g = globalThis as any;
    const z = g.Zotero;
    for (const [key, value] of Object.entries({
      "sync.storage.enabled": true,
      "sync.storage.protocol": "webdav",
      "sync.storage.scheme": "https",
      "sync.storage.url": "example.invalid/dav/",
      "sync.storage.username": "fixture",
    }))
      z.Prefs.set(key, value);
    z.Sync ??= {};
    z.Sync.Storage ??= {};
    const server = this;
    z.Sync.Storage.Mode = {
      WebDAV: class {
        /** Return the fake secret with the same API as the installed Zotero. */
        async getPassword() {
          return server.password;
        }
      },
    };
    g.DOMParser = DavParser;
    g.fetch = this.fetch.bind(this);
  }

  /** Simulate the DAV transport contract, including ETag conflicts and interrupted requests. */
  async fetch(url: string, init: RequestInit): Promise<Response> {
    const prefix = "https://example.invalid/dav/llm-for-zotero-lite/";
    const method = init.method!;
    this.requests.push(method + " " + url);
    if (
      !url.startsWith(prefix) ||
      init.redirect !== "error" ||
      init.credentials !== "omit"
    )
      throw new Error("Wrong DAV boundary");
    const key = url.slice(prefix.length);
    const headers = new Headers(init.headers);
    if (
      headers.get("Authorization") !==
      "Basic " + btoa("fixture:" + this.password)
    )
      return new Response(null, { status: 401 });
    if (this.failNext && (!this.failMethod || method === this.failMethod)) {
      const status = this.failNext;
      this.failNext = 0;
      return new Response(null, { status });
    }
    if (method === "MKCOL") {
      const status = this.folders.has(key) ? 405 : 201;
      this.folders.add(key);
      return new Response(null, { status });
    }
    const file = this.files.get(key);
    if (method === "PROPFIND") {
      if (!this.folders.has(key)) return new Response(null, { status: 404 });
      const row = (name: string, value?: FileVersion) =>
        `<D:response><D:href>${new URL(prefix + name).pathname}</D:href><D:propstat><D:prop>${value ? `<D:getetag>${value.etag}</D:getetag><D:getcontentlength>${value.bytes.length}</D:getcontentlength>` : "<D:resourcetype><D:collection></D:collection></D:resourcetype>"}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
      let body = row(key);
      if (headers.get("Depth") === "1")
        for (const [name, version] of this.files)
          if (name.startsWith(key)) body += row(name, version);
      return new Response(
        `<D:multistatus xmlns:D="DAV:">${body}</D:multistatus>`,
        { status: 207 },
      );
    }
    if (
      (headers.has("If-Match") && headers.get("If-Match") !== file?.etag) ||
      (headers.get("If-None-Match") === "*" && file)
    )
      return new Response(null, { status: 412 });
    if (method === "PUT") {
      if (!headers.has("If-Match") && !headers.has("If-None-Match"))
        throw new Error("Unconditional PUT");
      const bytes = Uint8Array.from(init.body as Uint8Array);
      const etag = testEtag(bytes);
      this.files.set(key, { bytes, etag });
      this.dirty.add(key);
      if (this.interruptAfterPut) {
        this.interruptAfterPut = false;
        throw new Error("Response lost: " + this.password);
      }
      return new Response(null, {
        status: file ? 204 : 201,
        headers: { ETag: etag },
      });
    }
    if (!file) return new Response(null, { status: 404 });
    if (method === "DELETE" && headers.has("If-Match")) {
      this.files.delete(key);
      this.dirty.add(key);
      return new Response(null, { status: 204 });
    }
    if (method === "GET")
      return new Response(file.bytes as BodyInit, {
        headers: { ETag: file.etag },
      });
    throw new Error("Unsupported DAV method");
  }
}
