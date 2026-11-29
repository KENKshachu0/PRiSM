import { describe, expect, it } from "bun:test";
import { androidAssetLinks, appleAppSiteAssociation } from "../src/routes/platform/apple.js";

describe("app association manifest compatibility", () => {
  it("keeps old machine and shop universal link destinations", () => {
    const association = appleAppSiteAssociation("TESTTEAM");
    expect(association.applinks.details[0]?.components).toEqual([
      { "/": "/t/*/*" }, { "/": "/t/*" },
    ]);
    expect(association.appclips.apps[0]).toBe("TESTTEAM.moe.neri.hinatago.prism");
  });

  it("requires valid Android signing certificate fingerprints", () => {
    expect(androidAssetLinks("not-a-fingerprint")).toEqual([]);
    const digest = Array(32).fill("AB").join(":");
    const links = androidAssetLinks(digest);
    expect(links).toHaveLength(1);
    expect(links[0]?.target.sha256_cert_fingerprints).toEqual([digest]);
  });
});
