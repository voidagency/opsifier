// biome-ignore-all lint/suspicious/noTemplateCurlyInString: a stack's file writes its variables that way
import { describe, expect, it } from "vitest";
import { fillIn, readReference, readStackReference } from "./users";

const DIGEST = `sha256:${"a".repeat(64)}`;

describe("the image a service is set to run", () => {
  it.each([
    ["nginx", { image: "nginx", tag: "latest", digest: null }],
    [
      "registry.example.com/team/Site:1.0",
      { image: "registry.example.com/team/site", tag: "1.0", digest: null },
    ],
    [
      "registry.example.com:5000/site",
      { image: "registry.example.com:5000/site", tag: "latest", digest: null },
    ],
    [`team/site@${DIGEST}`, { image: "team/site", tag: null, digest: DIGEST }],
    [`team/site:1.0@${DIGEST}`, { image: "team/site", tag: "1.0", digest: DIGEST }],
  ])("%s", (written, read) => expect(readReference(written)).toEqual(read));
});

describe("the image a stack's file names", () => {
  const values = new Map([
    ["REGISTRY", "registry.example.com"],
    ["TAG", "1.4"],
    ["IMAGE", "registry.example.com/team/shop:2.0"],
    ["EMPTY", ""],
  ]);
  const read = (written: string) => readStackReference(fillIn(written, values));

  it("is read with what its variables are set to", () => {
    const site = { image: "registry.example.com/team/site", digest: null };
    expect(read("$REGISTRY/team/site:$TAG")).toEqual({ ...site, tag: "1.4" });
    expect(read("${REGISTRY}/team/site:v${TAG}")).toEqual({ ...site, tag: "v1.4" });
    expect(read("registry.example.com/team/site:${UNSET:-3}")).toEqual({ ...site, tag: "3" });
    expect(read("registry.example.com/team/site:${EMPTY:-3}")).toEqual({ ...site, tag: "3" });
    expect(read("${IMAGE:?is needed}")).toEqual({
      image: "registry.example.com/team/shop",
      tag: "2.0",
      digest: null,
    });
  });

  it("can be any version of it when nobody knows which", () => {
    const any = { image: "registry.example.com/team/site", tag: null, digest: null };
    for (const written of [":${UNSET}", ":v$UNSET", ":${EMPTY}", "@${UNSET}", ":${UNSET:?is needed}"]) {
      expect(read(`registry.example.com/team/site${written}`), written).toEqual(any);
    }
    // Where it comes from says nothing by itself: a registry is known by more than one name.
    expect(read("${UNSET}/team/site:1.0")).toEqual({ image: "team/site", tag: "1.0", digest: null });
  });

  it("is no image at all when its name is not all there", () => {
    for (const written of [
      "${UNSET}",
      "registry.example.com/${UNSET}:1.0",
      "team/site${UNSET}",
      "team/$UNSET/a",
    ]) {
      expect(read(written), written).toBeNull();
    }
  });
});
