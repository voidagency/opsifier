import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CreatedApiKey, ImagesToPull, RegistryShares, TagsToPull } from "@opsifier/contract";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  fill,
  type SharingTests,
  sharing,
} from "../../../apps/server/src/features/registry/projects/testing";
import {
  PROJECT,
  REGISTRY,
  type RegistryTestContext,
  setupRegistryTests,
} from "../../../apps/server/src/features/registry/testing";
import { listenOnLoopback } from "../../../apps/server/src/testing/harness";
import { cliFor, errorOf, jsonOf, type TestedCli } from "./testing";

const HOST = "images.example.com";
const IMAGES = `${PROJECT}/${REGISTRY}`;

let test: RegistryTestContext;
let admin: SharingTests;
let server: Awaited<ReturnType<typeof listenOnLoopback>>;
let folder: string;
let cli: TestedCli;
let key: string;

const send = <T>(method: string, path: string, body?: unknown) => test.api<T>(path, method, body);
const french = () => ({ env: { LANG: "fr_FR.UTF-8", OPSIFIER_URL: server.url, OPSIFIER_API_KEY: key } });
/** The lines of a text, one bar between the cells of a table. */
const lines = (text: string) =>
  text
    .trimEnd()
    .split("\n")
    .map((line) => line.trim().replace(/ {2,}/g, " | "));

beforeAll(async () => {
  test = await setupRegistryTests();
  await test.deployRegistry();
  const domains = `/projects/${PROJECT}/services/${REGISTRY}/domains`;
  for (const { id } of (await send<{ domains: Array<{ id: string }> }>("GET", domains)).body.domains) {
    await send("DELETE", `${domains}/${id}`);
  }
  await send("POST", domains, { host: HOST, port: 5000 });
  const now = test.context.deps.now();
  fill(test.zot(), now - 86_400_000, "bakery/worker", "v1");
  fill(test.zot(), now, "bakery/site", "v1", "v2", "v3");
  fill(test.zot(), now, "museum/site", "v1");
  for (const project of ["bakery", "garage"]) {
    await send("POST", "/projects", { name: project });
    await send("POST", `/projects/${project}/services`, { name: "web" });
  }
  admin = sharing(send);
  await admin.open(IMAGES, "bakery", "bakery/*");
  await admin.setImage("bakery/web", `${HOST}/bakery/site:v3`);

  server = await listenOnLoopback(test.context.app);
  key = (await send<CreatedApiKey>("POST", "/me/api-keys", { name: "images", level: "write" })).body.token;
  folder = await mkdtemp(join(tmpdir(), "opsifier-images-"));
  cli = cliFor({ url: server.url, key }, folder, async () => undefined);
});

afterAll(async () => {
  await server.close();
  await test.close();
  await rm(folder, { recursive: true, force: true });
});

describe("opsifier images", () => {
  it("lists what a project can take, the last sent first", async () => {
    const found = jsonOf<ImagesToPull>(await cli.run(["images", "bakery"]));
    expect(found.images.map(({ image, newestTag }) => [image, newestTag])).toEqual([
      [`${HOST}/bakery/site`, "v3"],
      [`${HOST}/bakery/worker`, "v1"],
    ]);

    const [heading, first, second, ...rest] = lines((await cli.run(["images", "bakery", "--text"])).stdout);
    expect(heading).toBe("IMAGE | VERSION | SENT");
    expect(first).toMatch(/^images\.example\.com\/bakery\/site \| v3 \| \d{4}-/);
    expect(second).toContain("bakery/worker");
    expect(rest).toEqual([]);
  });

  it("narrows them down, and says how many it leaves out", async () => {
    const worker = jsonOf<ImagesToPull>(await cli.run(["images", "bakery", "--search", "work"]));
    expect(worker.images).toHaveLength(1);
    expect(lines((await cli.run(["images", "bakery", "-n", "1", "--text"])).stdout).at(-1)).toBe(
      "1 more. Add -n 2 to see them all.",
    );
    const none = await cli.run(["images", "bakery", "--search", "museum", "--text"]);
    expect(none.stdout.trim()).toBe("No image of that name for bakery.");
  });

  it("lists the versions of an image, with what each is made for and its size", async () => {
    const found = jsonOf<TagsToPull>(await cli.run(["images", "bakery", `${HOST}/bakery/site`]));
    expect(found.tags.map(({ tag }) => tag)).toEqual(["v3", "v2", "v1"]);

    const [heading, first] = lines(
      (await cli.run(["images", "bakery", `${HOST}/bakery/site`, "--text"])).stdout,
    );
    expect(heading).toBe("VERSION | PROCESSORS | SENT | SIZE");
    expect(first).toMatch(/^v3 \| amd64.* \| \d{4}-.* \| \d+(\.\d)? [KM]?B$/);
  });

  it("says who a registry is open to, and how many services depend on it", async () => {
    const answer = jsonOf<RegistryShares>(await cli.run(["images", IMAGES]));
    expect(answer.shares).toMatchObject([{ project: "bakery", images: ["bakery/*"], services: 1 }]);
    expect(lines((await cli.run(["images", IMAGES, "--text"], french())).stdout)).toEqual([
      "PROJET | IMAGES | SERVICES",
      "bakery | bakery/* | 1",
    ]);
  });

  it("sends whoever asks this of a copy to its original", async () => {
    const copies = `/projects/${PROJECT}/services/${REGISTRY}/registry/copies`;
    expect((await send("POST", copies, { name: "spare", node: "main" })).status).toBe(201);
    const { stdout } = await cli.run(["images", `${PROJECT}/spare`, "--text"]);
    expect(stdout.trim()).toBe(
      `${PROJECT}/spare is a copy of ${IMAGES}. What that one opens to the projects is open here too, once this copy takes its place.`,
    );
    const told = await cli.run(["images", `${PROJECT}/spare`, "--text"], french());
    expect(told.stdout).toContain(`${PROJECT}/spare est une copie de ${IMAGES}.`);
  });

  it("tells a project nothing is open to who can open it", async () => {
    const closed = await cli.run(["images", "garage", "--text"], french());
    expect(closed.stdout).toMatch(/^Aucun registre de ce panneau n'est ouvert à garage\./);

    // The names of what it can't take are not given away either.
    const other = await cli.run(["images", "garage", `${HOST}/bakery/site`]);
    expect(other.code).toBe(5);
    expect(errorOf(other).code).toBe("not_found");
  });

  it("says where to look when a service is created with an image that is not open to it", async () => {
    const refused = await cli.run(["create", "garage/site", "--image", `${HOST}/bakery/site:v3`]);
    expect(errorOf(refused)).toMatchObject({
      code: "image_not_shared",
      hint: "opsifier images <project> lists those it can take with no password.",
    });
    expect((await cli.run(["status", "garage/site"])).code).toBe(5);

    const made = await cli.run(["create", "bakery/site", "--image", `${HOST}/bakery/site:v3`]);
    expect(made.code, made.stderr).toBe(0);
  });

  it.each([
    [["images"]],
    [["images", "bakery", `${HOST}/bakery/site`, "more"]],
    [["images", "bakery", `${HOST}/bakery/site`, "--search", "site"]],
    [["images", IMAGES, "-n", "2"]],
    [["images", "bakery", "-n", "none"]],
  ])("refuses what makes no sense: %s", async (argv) => {
    expect((await cli.run(argv)).code).toBe(2);
  });

  it("says that a stopped registry is why its images are missing", async () => {
    const { id } = (await send<{ id: string }>("POST", `/projects/${PROJECT}/services/${REGISTRY}/stop`))
      .body;
    await test.waitFor(id);
    expect((await cli.run(["images", "bakery", "--text"])).stdout).toContain(
      `${IMAGES} is stopped: its images are not in the list.`,
    );
  });
});
