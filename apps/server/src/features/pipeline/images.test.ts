import type { ImageBuild } from "@opsifier/contract";
import { afterEach, beforeEach, expect, it } from "vitest";
import { type ImagePanel, openWithImage, REGISTRY, RULES } from "../images/testing";
import { Callers, refusalOf, type Send } from "./testing";

/** What is in production may be set to a name that an image of its project takes, such as `latest`. */

const SOLD = `${REGISTRY}/acme/shop`;
const IMAGE = "/projects/shop/images/app";
const MAIN = { ref: { kind: "branch", name: "main" } };

let images: ImagePanel;
let panel: Callers;

beforeEach(async () => {
  images = await openWithImage();
  panel = new Callers(images.app, images.admin);
  await panel.serverStages();
  await panel.deployed("web", "nginx:1.26");
});

afterEach(() => images.context.close());

const built = async () => images.settled(await panel.must<ImageBuild>("POST", `${IMAGE}/builds`, MAIN));

it("leaves what the images of its project are made from, and called, to people", async () => {
  const { number } = await built();
  await panel.turn(true);
  await panel.turnProject(true);
  const key = await panel.newKey();
  const ofProject = await panel.newKey({ projects: ["shop"], name: "its own" });
  const nameBy = (send: Send) =>
    send("POST", `${IMAGE}/tags`, { build: number, name: "live", replace: true });
  // Until something is in production there, any key that may work in the project gives a name.
  expect((await nameBy(ofProject)).status).toBe(202);
  await panel.declare("web", "production");
  expect(await refusalOf(nameBy(ofProject))).toEqual([403, "production"]);

  const asked = (send: Send) => [
    nameBy(send),
    send("POST", `${IMAGE}/builds`, MAIN),
    send("POST", `${IMAGE}/builds/${number}/retry`),
    send("PUT", IMAGE, { rules: RULES }),
    send("PUT", `${IMAGE}/secrets/TOKEN`, { value: "a-value-of-its-own" }),
    send("DELETE", IMAGE, { confirm: "app" }),
    send("POST", "/projects/shop/images", { name: "other" }),
  ];
  for (const answer of asked(key)) {
    expect(await refusalOf(answer)).toEqual([403, "production"]);
  }
  for (const answer of asked(await panel.commandLine())) {
    expect(await refusalOf(answer)).toEqual([403, "browser_required"]);
  }
  // They are still read, and still built by a person.
  expect((await key("GET", `${IMAGE}/builds`)).status).toBe(200);
  expect((await built()).status).toBe("succeeded");
});

it("lets a program build a commit under a name of its own, which nothing in production is set to", async () => {
  images.servesTo(images.context.docker);
  const first = await built();
  await panel.deployed("live", `${SOLD}:main`);
  await panel.declare("live", "production");
  await panel.turn(true);
  await panel.turnProject(true);
  const programs = [await panel.newKey(), await panel.commandLine(), await panel.pipelineKey()];
  for (const [index, send] of programs.entries()) {
    const commit = { ref: { kind: "commit", name: images.push("branch", "main") } };
    // With a name that somebody chose, or in place of an image that has one, it is for a person again.
    for (const more of [{ names: ["main"] }, { replace: true }]) {
      expect((await send("POST", `${IMAGE}/builds`, { ...commit, ...more })).status, String(index)).toBe(403);
    }
    const asked = await send<ImageBuild>("POST", `${IMAGE}/builds`, commit);
    expect(asked.status, JSON.stringify(asked.body)).toBe(202);
    const { status, names } = await images.settled(asked.body);
    expect([status, names]).toMatchObject([
      "succeeded",
      [{ name: expect.stringMatching(/^commit-/), moves: false }],
    ]);
  }
  await panel.done("/projects/shop/services/live/deploy");
  const { spec } = (await images.context.docker.inspectService("shop_live")) ?? {};
  expect(spec?.TaskTemplate.ContainerSpec.Image).toBe(`${SOLD}@${first.digest}`);
});

it("holds nothing back in the images of another project", async () => {
  await panel.declare("web", "production");
  await panel.must("POST", "/projects", { name: "lab" });
  const key = await panel.newKey();
  const other = await key("PUT", "/projects/lab/images/none/secrets/TOKEN", { value: "a-value-of-its-own" });
  expect(other.status).toBe(404);
});
