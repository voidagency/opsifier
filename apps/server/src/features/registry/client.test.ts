import { describe, expect, it } from "vitest";
import { type AskRegistry, countTags, goesBySettings, listImages, listTags } from "./client";
import type { HttpAnswer } from "./http";
import { type RegistryRequest, RegistryUnreachableError } from "./transport";

const answer = (status: number, body: unknown = ""): HttpAnswer => ({
  status,
  headers: new Map(),
  body: Buffer.from(typeof body === "string" ? body : JSON.stringify(body)),
});

/** Answers in turn, and remembers what was asked. */
function registry(...answers: HttpAnswer[]) {
  const asked: RegistryRequest[] = [];
  const ask: AskRegistry = async (requests) => {
    asked.push(...requests);
    return answers.splice(0, requests.length);
  };
  return { ask, asked };
}

const image = (Name: string, more: object = {}) => ({
  Name,
  LastUpdated: "2026-05-01T08:00:00.123456789Z",
  Size: "363000000",
  DownloadCount: 4,
  NewestImage: { Tag: "v1" },
  ...more,
});

const imagesPage = (Results: unknown[], TotalCount = Results.length) =>
  answer(200, { data: { RepoListWithNewestImage: { Page: { TotalCount }, Results } } });

const DIGEST = `sha256:${"a".repeat(64)}`;
const tag = (Tag: string, more: object = {}) => ({
  Tag,
  Digest: DIGEST,
  Size: "1000",
  PushTimestamp: "2026-05-01T08:00:00Z",
  TaggedTimestamp: "2026-05-01T08:00:00Z",
  LastUpdated: "2026-04-30T08:00:00Z",
  DownloadCount: 2,
  Manifests: [{ Platform: { Os: "linux", Arch: "amd64" } }],
  ...more,
});
const tagsPage = (...Results: unknown[]) => answer(200, { data: { ImageList: { Results } } });

describe("what a registry says of its images", () => {
  it("is read as Zot gives it: sizes in letters, dates past the millisecond", async () => {
    const { ask } = registry(imagesPage([image("team/site")]));

    expect(await listImages(ask)).toEqual({
      total: 1,
      images: [
        {
          name: "team/site",
          newestTag: "v1",
          bytes: 363_000_000,
          pushedAt: "2026-05-01T08:00:00.123Z",
          downloads: 4,
        },
      ],
    });
  });

  it("leaves out a name no image can have, and what is not what it should be", async () => {
    const { ask } = registry(
      imagesPage([
        image("<script>alert(1)</script>"),
        image("../../etc"),
        image("team/odd", {
          LastUpdated: "0001-01-01T00:00:00Z",
          Size: "a lot",
          DownloadCount: -5,
          NewestImage: { Tag: "<b>" },
        }),
      ]),
    );

    const { images } = await listImages(ask);
    expect(images).toEqual([{ name: "team/odd", newestTag: null, bytes: 0, pushedAt: null, downloads: 0 }]);
  });

  it("is asked for page after page, and an image that moved meanwhile is there once", async () => {
    const names = Array.from({ length: 200 }, (_, index) => image(`many/image-${index}`));
    const { ask, asked } = registry(
      imagesPage(names, 201),
      imagesPage([names[199], image("many/last")], 201),
    );

    const { images, total } = await listImages(ask);

    expect(images).toHaveLength(201);
    expect(total).toBe(201);
    expect(asked.map(({ body }) => /offset:(\d+)/.exec(body ?? "")?.[1])).toEqual(["0", "200"]);
  });

  it.each([
    ["an error", answer(500, "oops")],
    ["a page", answer(200, "<html></html>")],
    ["an answer to something else", answer(200, { data: null, errors: [{ message: "no" }] })],
  ])("counts as silence when it is %s", async (_what, said) => {
    await expect(listImages(registry(said).ask)).rejects.toBeInstanceOf(RegistryUnreachableError);
  });
});

describe("what it says of one image", () => {
  it("is its tags, the latest first, with the processors each is made for", async () => {
    const { ask } = registry(
      tagsPage(
        tag("old"),
        tag("new", {
          PushTimestamp: "2026-05-02T08:00:00Z",
          Manifests: [
            { Platform: { Os: "linux", Arch: "arm64" } },
            { Platform: { Os: "linux", Arch: "amd64" } },
            { Platform: { Os: "unknown", Arch: "unknown" } },
          ],
        }),
        tag("not a tag"),
        tag("undigested", { Digest: "sha256:short" }),
      ),
    );

    const { tags, total } = await listTags(ask, "team/site");

    expect(total).toBe(2);
    expect(tags).toMatchObject([
      { tag: "new", platforms: ["linux/amd64", "linux/arm64"] },
      { tag: "old", digest: DIGEST, bytes: 1000, builtAt: "2026-04-30T08:00:00.000Z" },
    ]);
  });

  it("dates a tag by when it was put there, or by what it names since", async () => {
    const none = "0001-01-01T00:00:00Z";
    const { ask, asked } = registry(
      tagsPage(
        tag("promoted", { TaggedTimestamp: "2026-05-04T08:00:00Z" }),
        tag("sent-again", { PushTimestamp: "2026-05-03T08:00:00Z", TaggedTimestamp: "2026-04-01T08:00:00Z" }),
        tag("half-known", { PushTimestamp: none, TaggedTimestamp: "2026-05-02T08:00:00Z" }),
        tag("unknown", { PushTimestamp: none, TaggedTimestamp: none }),
      ),
    );

    const { tags } = await listTags(ask, "team/site");

    expect(tags.map(({ tag, pushedAt }) => [tag, pushedAt?.slice(0, 10) ?? null])).toEqual([
      ["promoted", "2026-05-04"],
      ["sent-again", "2026-05-03"],
      ["half-known", "2026-05-02"],
      ["unknown", null],
    ]);
    expect(asked[0]?.body).toContain("PushTimestamp TaggedTimestamp");
  });

  it("is never asked of a name that could end the question it is written in", async () => {
    const { ask, asked } = registry();
    expect(await listTags(ask, 'x"){}}')).toEqual({ tags: [], total: 0 });
    expect(asked).toEqual([]);
  });

  it("counts the tags of many at once, and does without the one it has no answer for", async () => {
    const { ask, asked } = registry(
      answer(200, { name: "a", tags: ["1", "2"] }),
      answer(404),
      answer(200, { name: "c", tags: null }),
    );
    expect(await countTags(ask, ["a", "b", "c"])).toEqual([2, null, 0]);
    expect(asked.map(({ path }) => path)).toEqual(["/v2/a/tags/list", "/v2/b/tags/list", "/v2/c/tags/list"]);
  });
});

describe("a registry", () => {
  it("goes by new settings once it knows the account that only they have, and what that one may see", async () => {
    const said = (status: number) => goesBySettings(registry(answer(status)).ask, "opsifier/abc");
    expect([await said(401), await said(403), await said(404)]).toEqual([false, false, true]);
  });
});
