/** Test only synthetic preferences and the fake WebDAV endpoint. */
import assert from "node:assert/strict";
import { config } from "../../package.json";
import { DavServer } from "./harness/davServer";
import {
  authorizeWebDav,
  cancelWebDavRequests,
  getWebDavReadiness,
  isWebDavEnabled,
  openWebDav,
  parseDavList,
  WebDavAccountChanged,
  WebDavConflict,
} from "../../src/services/sync/webdav";

/** Restore all globals after each in-process transport test. */
describe("Lite WebDAV boundary", function () {
  const globals = globalThis as any;
  const prefix = config.prefsPrefix + ".";
  const original = new Map<string, unknown>();
  const prefs = new Map<string, unknown>();
  const bytes = new Uint8Array([5, 1, 9, 2]);
  let server: DavServer;
  let userId: number;

  /** Install a fresh, isolated credential provider without access to a database. */
  beforeEach(function () {
    userId = 115;
    for (const key of ["Zotero", "ztoolkit", "fetch", "DOMParser"])
      original.set(key, globals[key]);
    prefs.clear();
    globals.Zotero = {
      Users: { getCurrentUserID: () => userId },
      Prefs: {
        get: (key: string) => prefs.get(key),
        set: (key: string, value: unknown) => prefs.set(key, value),
      },
      get DB() {
        throw new Error("Native SQL is forbidden");
      },
    };
    globals.ztoolkit = { getGlobal: (key: string) => globals[key] };
    server = new DavServer();
    server.install();
  });

  /** Leave no test credentials, active requests or replaced platform APIs. */
  afterEach(function () {
    cancelWebDavRequests();
    for (const [key, value] of original)
      if (value === undefined) delete globals[key];
      else globals[key] = value;
    original.clear();
  });

  /** Mirror opt-in after validating the destination. */
  async function enable() {
    await authorizeWebDav();
    prefs.set(prefix + "syncEnabled", true);
    return openWebDav("data");
  }

  it("does not connect for default, legacy, missing or incomplete settings", async function () {
    assert.equal(isWebDavEnabled(), false);
    assert.equal(getWebDavReadiness().ready, true);
    prefs.set(prefix + "syncEnabled", true);
    await assert.rejects(openWebDav("data"), /off/);
    server.password = "";
    await assert.rejects(authorizeWebDav(), /password/);
    prefs.set("sync.storage.scheme", "http");
    assert.equal(getWebDavReadiness().ready, false);
    prefs.set("sync.storage.scheme", "https");
    prefs.set("sync.storage.url", "user:secret@example.invalid/dav");
    assert.equal(getWebDavReadiness().ready, false);
    await assert.rejects(authorizeWebDav(), /configure HTTPS WebDAV/);
    userId = 0;
    assert.deepEqual(getWebDavReadiness(), {
      ready: false,
      reason: "not-signed-in",
    });
    assert.deepEqual(server.requests, []);
  });

  it("binds transfers to one account and destination without retaining credentials", async function () {
    const store = await enable();
    await store.put("devices", "local.zip", bytes, null);
    assert.deepEqual([...server.files.keys()], ["user-115/devices/local.zip"]);
    assert.ok(
      server.requests.every(
        (r) =>
          r.includes("/dav/llm-for-zotero-lite/") &&
          !r.includes("/dav/zotero/"),
      ),
    );
    const own = [...prefs].filter(([key]) => key.startsWith(prefix));
    assert.doesNotMatch(
      JSON.stringify([own, server.requests]),
      /fixture|secret/,
    );
    const count = server.requests.length;
    userId = 777;
    await assert.rejects(openWebDav("data"), WebDavAccountChanged);
    await assert.rejects(store.list("devices"), WebDavAccountChanged);
    userId = 115;
    prefs.set("sync.storage.username", "different");
    await assert.rejects(openWebDav("data"), WebDavAccountChanged);
    assert.equal(server.requests.length, count);
  });

  it("blocks traversal and cross-section access, including after opt-out", async function () {
    const store = await enable();
    const before = server.requests.length;
    for (const name of [
      "../outside",
      "%2E%2E",
      "https://else.invalid",
      "sub/file",
      "..",
      "a\\b",
      "file?query",
    ])
      await assert.rejects(store.remove("devices", name, '"1"'));
    await assert.rejects(store.list("mineru"));
    await assert.rejects(openWebDav("mineru"), /off/);
    prefs.set(prefix + "syncEnabled", false);
    await assert.rejects(store.get("devices", "old.zip"));
    cancelWebDavRequests();
    prefs.set(prefix + "syncEnabled", true);
    await assert.rejects(
      store.put("devices", "old.zip", bytes, null),
      /cancelled/,
    );
    assert.equal(server.requests.length, before);
  });

  it("retains the winner on conflicting PUT and DELETE and refuses an unknown version", async function () {
    const a = await enable();
    const b = await openWebDav("data");
    const first = await a.put("devices", "same.zip", bytes, null);
    const next = await b.put("devices", "same.zip", new Uint8Array([7]), first);
    assert.notEqual(next, first);
    await assert.rejects(
      a.put("devices", "same.zip", bytes, null),
      WebDavConflict,
    );
    await assert.rejects(
      a.put("devices", "same.zip", bytes, first),
      WebDavConflict,
    );
    await assert.rejects(
      a.remove("devices", "same.zip", first),
      WebDavConflict,
    );
    await assert.rejects(a.remove("devices", "same.zip", ""), /ETag/);
    await assert.rejects(a.get("devices", "same.zip", first), WebDavConflict);
    assert.deepEqual([...(await a.get("devices", "same.zip", next))], [7]);
    await b.remove("devices", "same.zip", next);
    assert.equal((await a.list("devices")).size, 0);
  });

  it("delegates a Digest challenge to Zotero using only Lite request paths", async function () {
    const endpoint = globals.fetch;
    const mode = globals.Zotero.Sync.Storage.Mode.WebDAV.prototype;
    mode._parseDigestParams = () => ({
      realm: "fixture",
      nonce: "fixture-nonce",
      qop: "auth",
    });
    const paths: string[] = [];
    mode._computeDigestAuth = (method: string, path: string) => {
      paths.push(method + " " + path);
      return "Digest fixture-response";
    };
    globals.fetch = (url: string, init: RequestInit) => {
      const headers = new Headers(init.headers);
      if (headers.get("Authorization") !== "Digest fixture-response")
        return new Response(null, {
          status: 401,
          headers: {
            "WWW-Authenticate":
              'Digest realm="fixture", nonce="fixture-nonce", qop="auth"',
          },
        });
      headers.set(
        "Authorization",
        "Basic " + btoa("fixture:" + server.password),
      );
      return endpoint(url, { ...init, headers });
    };
    await enable();
    assert.ok(
      paths.length > 1 &&
        paths.every((path) => path.includes(" /dav/llm-for-zotero-lite/")),
    );
  });

  it("rejects an oversized declared body before reading it", async function () {
    const store = await enable();
    globals.fetch = async () =>
      new Response("short", {
        status: 207,
        headers: { "Content-Length": "10000000000" },
      });
    await assert.rejects(store.list("devices"), /size limit/);
  });

  it("stops at permission errors and invalid DAV responses without storing a grant", async function () {
    server.failNext = 403;
    await assert.rejects(authorizeWebDav(), /403.*permissions/);
    assert.equal(prefs.has(prefix + "syncWebDavScope"), false);
    assert.equal(server.requests.length, 1);
    assert.throws(
      () =>
        parseDavList(
          '<D:multistatus xmlns:D="DAV:"></D:multistatus>',
          "https://example.invalid/",
        ),
      /incomplete/,
    );
    assert.throws(
      () => parseDavList("<!DOCTYPE test>", "https://example.invalid/"),
      /Invalid/,
    );
    assert.equal(server.files.size, 0);
  });
});
