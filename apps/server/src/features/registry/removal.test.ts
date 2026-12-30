import type { ActionPage } from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DockerDriverError } from "../../core/docker";
import { apiErrorOf } from "../../testing/harness";
import { insertReleaseRow } from "../releases/repo";
import { findService } from "../services/repo";
import { LIST_OF_IMAGES, type ZotRequest } from "./simulated-zot";
import { PROJECT, REGISTRY_URL, type RegistryTestContext, setupRegistryTests } from "./testing";

const IMAGE = "team/site";
const TWO = ["amd64", "arm64"];
let test: RegistryTestContext;

const ago = (days: number) => new Date(test.context.deps.now() - days * 86_400_000).toISOString();
const ask = (tag: string) => test.api(`${REGISTRY_URL}/tags`, "DELETE", { image: IMAGE, tag, confirm: tag });
const remove = async (tag: string) => (await ask(tag)).status;
const tags = () => (test.zot().images.get(IMAGE) ?? []).map(({ tag }) => tag).sort();
/** All that its disk holds of the image once it has gone through it: the manifests, then the files. */
const parts = () => {
  const zot = test.zot();
  zot.collect();
  const { manifests, files } = zot.contentsOf(IMAGE);
  return [[...manifests.keys()].sort(), [...files.keys()].sort()];
};
const listedIn = (digest: string) => {
  const text = test.zot().contentsOf(IMAGE).manifests.get(digest)?.text ?? "{}";
  return (JSON.parse(text) as { manifests?: Array<{ digest: string }> }).manifests ?? [];
};

/** Does something once, right after the registry has answered the first of the requests that `isTheOne` finds. */
function after(isTheOne: (request: ZotRequest) => boolean, happen: () => void): void {
  const zot = test.zot();
  const answer = zot.answer.bind(zot);
  zot.answer = (request) => {
    const given = answer(request);
    if (isTheOne(request)) {
      zot.answer = answer;
      happen();
    }
    return given;
  };
}
/** What the panel reads of a version before it deletes anything. */
const isRead = ({ path }: ZotRequest) => path.includes("/blobs/sha256:");
const isByDigest = ({ method, path }: ZotRequest) =>
  method === "DELETE" && path.includes("/manifests/sha256:");
/** Has a service go back to a version by its digest. */
async function keepFor(service: string, digest: string): Promise<void> {
  const { db } = test.context.deps;
  await test.api(`/projects/${PROJECT}/services`, "POST", { type: "app", name: service });
  insertReleaseRow(db, {
    serviceId: findService(db, PROJECT, service)?.id ?? "",
    imageId: "sha256:local",
    sizeBytes: null,
    requestedRef: null,
    builtCommit: null,
    ociRevision: null,
    rollbackOf: null,
    actorEmail: null,
    actionId: null,
    snapshot: "",
    createdAt: new Date(),
    number: 1,
    image: `registry.example.com/${IMAGE}:moved`,
    digest: `registry.example.com/${IMAGE}@${digest}`,
  });
}

beforeEach(async () => {
  test = await setupRegistryTests();
  await test.deployRegistry();
});

afterEach(() => test.context.close());

describe("what a deleted tag named", () => {
  it("goes with it, down to the images of a list and what only they are made of", async () => {
    const zot = test.zot();
    zot.push(IMAGE, "v2", { pushedAt: ago(1), layers: { base: 5000, two: 20 } });
    const others = parts();
    zot.push(IMAGE, "v1", { pushedAt: ago(9), layers: { base: 5000, one: 10 }, arch: TWO, attested: true });
    expect(await remove("v1")).toBe(200);
    expect(parts()).toEqual(others);
    expect(tags()).toEqual(["v2"]);
  });

  it("goes with the last tag of its image", async () => {
    test.zot().push(IMAGE, "v1", { pushedAt: ago(9), arch: TWO });
    expect(await remove("v1")).toBe(200);
    expect(parts()).toEqual([[], []]);
  });

  it("stays while another tag names it", async () => {
    const zot = test.zot();
    zot.push(IMAGE, "v1", { pushedAt: ago(9), arch: TWO });
    zot.tag(IMAGE, "v1", "latest", ago(1));
    const before = parts();
    expect(await remove("v1")).toBe(200);
    expect(parts()).toEqual(before);
    expect(tags()).toEqual(["latest"]);
    expect(await remove("latest")).toBe(200);
    expect(parts()).toEqual([[], []]);
  });

  it("leaves another list the image they both hold", async () => {
    const zot = test.zot();
    const [shared, alone] = listedIn(zot.push(IMAGE, "v1", { pushedAt: ago(9), arch: TWO }).digest);
    const text = JSON.stringify({ schemaVersion: 2, mediaType: LIST_OF_IMAGES, manifests: [shared] });
    const other = zot.put(IMAGE, "intel", { type: LIST_OF_IMAGES, text }, ago(3));
    expect(await remove("v1")).toBe(200);
    const [manifests] = parts();
    expect(manifests).toEqual([other, shared?.digest].sort());
    expect(manifests).not.toContain(alone?.digest);
  });

  it("stays when it is given another name in the meantime", async () => {
    const zot = test.zot();
    const { digest } = zot.push(IMAGE, "v1", { pushedAt: ago(9) });
    const { type = "", text = "" } = zot.contentsOf(IMAGE).manifests.get(digest) ?? {};
    after(isRead, () => zot.put(IMAGE, "again", { type, text }, ago(0)));
    expect(await remove("v1")).toBe(200);
    expect(tags()).toEqual(["again"]);
    expect(parts()[0]).toEqual([digest]);
  });

  it("stays when a service kept it to go back to by its digest", async () => {
    await keepFor("web", test.zot().push(IMAGE, "v1", { pushedAt: ago(9), arch: TWO }).digest);
    const before = parts();
    expect(await remove("v1")).toBe(200);
    expect(tags()).toEqual([]);
    expect(parts()).toEqual(before);
  });

  it("stays while there is no telling what is used, and the tag goes all the same", async () => {
    test.zot().push(IMAGE, "v1", { pushedAt: ago(9) });
    const before = parts();
    test.context.docker.listComposeContainers = () =>
      Promise.reject(new DockerDriverError("Docker is busy", 500));
    expect(await remove("v1")).toBe(200);
    expect(tags()).toEqual([]);
    expect(parts()).toEqual(before);
  });
});

describe("a tag that is sent again while it is being deleted", () => {
  it.each(["that nobody needs", "that a service kept to go back to"])(
    "stays with what it names now, after a version %s",
    async (which) => {
      const zot = test.zot();
      const old = zot.push(IMAGE, "v1", { pushedAt: ago(9) }).digest;
      if (which.includes("service")) {
        await keepFor("web", old);
      }
      let sent = "";
      after(
        ({ path }) => path.includes("/search"),
        () => {
          sent = zot.push(IMAGE, "v1", { pushedAt: ago(0), arch: TWO }).digest;
        },
      );
      const answer = await ask("v1");
      expect([answer.status, apiErrorOf(answer).code]).toEqual([409, "registry_tag_moved"]);
      expect(zot.images.get(IMAGE)).toEqual([expect.objectContaining({ tag: "v1", digest: sent })]);
      expect(zot.contentsOf(IMAGE).manifests.has(sent)).toBe(true);
    },
  );

  it("stays as well when it comes right before the deletion, and is not said to be gone", async () => {
    const zot = test.zot();
    const old = zot.push(IMAGE, "v1", { pushedAt: ago(9) }).digest;
    let looks = 0;
    const isLastLook = ({ path }: ZotRequest) => path.endsWith("/tags/list") && ++looks === 2;
    after(isLastLook, () => zot.push(IMAGE, "v1", { pushedAt: ago(0) }));
    const answer = await ask("v1");
    expect([answer.status, apiErrorOf(answer).code]).toEqual([409, "registry_tag_moved"]);
    // What was there when somebody chose to delete it is gone, and nothing else.
    expect(tags()).toEqual(["v1"]);
    expect(zot.contentsOf(IMAGE).manifests.has(old)).toBe(false);
    expect(zot.contentsOf(IMAGE).manifests.size).toBe(1);

    await keepFor("web", zot.images.get(IMAGE)?.[0]?.digest ?? "");
    after(isRead, () => zot.push(IMAGE, "v1", { pushedAt: ago(0), builtAt: ago(1) }));
    expect(await remove("v1")).toBe(409);
    expect(tags()).toEqual(["v1"]);
  });
});

describe("a deletion that does not go as it should", () => {
  const history = async () =>
    (await test.api<ActionPage>("/actions?limit=100")).body.items.map(({ type, title }) => [type, title]);
  const DELETED = ["registry.tag-delete", `Delete ${IMAGE}:v1 from ${PROJECT}/images`];
  const SENT = { pushedAt: "2026-06-01T10:00:00.000Z", arch: TWO, attested: true };
  let list: string;
  let child: string;

  beforeEach(() => {
    list = test.zot().push(IMAGE, "v1", SENT).digest;
    child = listedIn(list)[0]?.digest ?? "";
  });

  it("is done all the same after one answer that nobody expects", async () => {
    const zot = test.zot();
    const answer = zot.answer.bind(zot);
    let asked = 0;
    zot.answer = (request) => {
      asked += isByDigest(request) ? 1 : 0;
      return isByDigest(request) && asked === 2 ? { status: 500 } : answer(request);
    };
    expect(await remove("v1")).toBe(200);
    expect(parts()).toEqual([[], []]);
    expect(await history()).toContainEqual(DELETED);
  });

  it("is done when only the search of the registry still names the tag", async () => {
    const zot = test.zot();
    const answer = zot.answer.bind(zot);
    const found = new Map<string, ReturnType<typeof answer>>();
    zot.answer = (request) => {
      if (!request.path.endsWith("/ext/search")) {
        return answer(request);
      }
      const given = found.get(request.body) ?? answer(request);
      found.set(request.body, given);
      return given;
    };
    expect(await remove("v1")).toBe(200);
    expect(parts()).toEqual([[], []]);
  });

  it("leaves a tag that is sent again as it was, with all that it names", async () => {
    const zot = test.zot();
    // The list goes first. By the time its images are to go, somebody has sent the same one again.
    after(isByDigest, () => zot.push(IMAGE, "v1", SENT));
    const answer = await ask("v1");
    expect([answer.status, apiErrorOf(answer).code]).toEqual([409, "registry_tag_moved"]);
    expect(tags()).toEqual(["v1"]);
    expect(zot.contentsOf(IMAGE).manifests.has(list)).toBe(true);
    expect(listedIn(list).every(({ digest }) => zot.contentsOf(IMAGE).manifests.has(digest))).toBe(true);
  });

  it("takes the tag and leaves what the registry won't let go of", async () => {
    const zot = test.zot();
    const answer = zot.answer.bind(zot);
    zot.answer = (request) =>
      isByDigest(request) && request.path.endsWith(child) ? { status: 500 } : answer(request);
    expect(await remove("v1")).toBe(200);
    expect(tags()).toEqual([]);
    expect([...zot.contentsOf(IMAGE).manifests.keys()]).toEqual([child]);
    expect(await history()).toContainEqual(DELETED);
  });

  it("has taken what it took when the registry falls silent in the middle of it", async () => {
    const zot = test.zot();
    const { docker } = test.context;
    const { execConversation } = docker;
    let isSilent = false;
    docker.execConversation = (options) => {
      const talk = execConversation?.(options);
      return (
        talk && { heard: (piece, to) => (isSilent ? to.end(1, "nc: timed out\n") : talk.heard(piece, to)) }
      );
    };
    after(isByDigest, () => {
      isSilent = true;
    });
    expect(await remove("v1")).toBe(200);
    expect(tags()).toEqual([]);
    expect(zot.contentsOf(IMAGE).manifests.has(list)).toBe(false);
    expect(zot.contentsOf(IMAGE).manifests.has(child)).toBe(true);
    expect(await history()).toContainEqual(DELETED);

    isSilent = false;
    zot.push(IMAGE, "v2", { pushedAt: ago(9) });
    after(isRead, () => {
      isSilent = true;
    });
    expect(await remove("v2")).toBe(503);
    expect(tags()).toEqual(["v2"]);
  });
});
