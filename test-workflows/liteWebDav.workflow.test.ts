import "./hostSurfaceBootstrap";
import { assert } from "chai";
import {
  parseDavList,
  isWebDavEnabled,
  openWebDav,
} from "../src/services/sync/webdav";

/** Exercise real Gecko DOM and disabled-state handling in a disposable profile. */
describe("Lite WebDAV host boundary", function () {
  /** A server may split properties across status blocks or include unrelated paths. */
  it("accepts direct account objects only, with a browser-parsed DAV namespace", function () {
    const path = "/dav/lite%20data/llm-for-zotero-lite/user-42/devices/";
    const url = `https://example.invalid${path}`;
    const response = `<?xml version="1.0" encoding="UTF-8"?><d:multistatus xmlns:d="DAV:">
      <d:response><d:href>${path}</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
      <d:response><d:href>${url}device.zip</d:href>
        <d:propstat><d:prop><d:getetag>&quot;v1&quot;</d:getetag><d:getcontentlength>47</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
        <d:propstat><d:prop><d:getetag/></d:prop><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat>
      </d:response>
      <d:response><d:href>https://else.invalid${path}device.zip</d:href></d:response>
      <d:response><d:href>${path}sub%2Fother.zip</d:href></d:response>
      <d:response><d:href>/dav/zotero/paper.zip</d:href></d:response>
    </d:multistatus>`;
    assert.deepEqual(
      [...parseDavList(response, url).values()],
      [{ name: "device.zip", etag: '"v1"', size: 47 }],
    );
  });

  /** Both choices must fail closed without opening the credential manager. */
  it("leaves both transports disabled at startup", async function () {
    assert.include(Zotero.DataDirectory.dir, ".scaffold/test/data");
    assert.isFalse(isWebDavEnabled());
    for (const choice of ["data", "mineru"] as const) {
      const result = await openWebDav(choice).then(
        () => false,
        () => true,
      );
      assert.isTrue(result);
    }
  });
});
