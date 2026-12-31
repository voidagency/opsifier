import {
  type ActionEntry,
  type CheckedDeployDetail,
  commitImageName,
  type DryRunAnswer,
  type ImageBuild,
} from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { imageBuilds, pipelineRequests, requestKeys } from "../../core/db/schema";
import { holdBuilds, type ImagePanel, openWithImage, REGISTRY } from "../images/testing";
import { Callers, heldInPlace, hoursAround, refusalOf, type Send, versionOf } from "./testing";

/** What a delivery pipeline asks for, from the code to the image, to the site, and back. */

const SOLD = `${REGISTRY}/acme/shop`;
const BUILDS = "/projects/shop/images/app/builds";
const WEB = "/projects/shop/services/web";
const CHECKED = `${WEB}/checked-deploys`;

type Repeated = { repeated?: boolean };

let images: ImagePanel;
let person: Callers;
let courier: Send;

const commitOf = (name: string) => ({ ref: { kind: "commit", name } });
const build = (send: Send, body: object) => send<ImageBuild & Repeated>("POST", BUILDS, body);
const deploy = (send: Send, body: object) => send<ActionEntry & Repeated>("POST", CHECKED, body);
const revert = (send: Send, id: string, more: object = {}) =>
  send<ActionEntry & Repeated>("POST", `${CHECKED}/${id}/revert`, { confirm: "web", ...more });
const tried = async (answer: ReturnType<Send>) => {
  const { status, body } = await answer;
  expect(status, JSON.stringify(body)).toBe(200);
  return body as DryRunAnswer;
};

const stop = async () => (await person.pipeline()).stop;
const rowsOf = (table: typeof pipelineRequests | typeof requestKeys) =>
  images.deps.db.select().from(table).all();
/** Which of these names of the image leads to what runs. */
const running = (...tags: string[]) =>
  versionOf(
    images.context,
    "shop_web",
    tags.map((tag) => `${SOLD}:${tag}`),
  );

/** What somebody has just pushed, built because a pipeline asked for it. */
async function builtByCourier(): Promise<ImageBuild> {
  const { status, body } = await build(courier, commitOf(images.push("branch", "main")));
  expect(status, JSON.stringify(body)).toBe(202);
  return images.settled(body);
}

beforeEach(async () => {
  images = await openWithImage();
  images.servesTo(images.context.docker);
  person = new Callers(images.app, images.admin);
  await person.serverStages();
  await images.built({ kind: "branch", name: "main" });
  await person.deployed("web", `${SOLD}:main`);
  await person.declare("web", "staging");
  await person.turnProject(true);
  await person.turn(true);
  courier = await person.pipelineKey();
});

afterEach(() => images.context.close());

describe("a delivery pipeline that asks with keys", () => {
  it("goes from a commit to its image, to the site and back, and each is done once", async () => {
    const commit = images.push("branch", "main");
    const wanted = { ...commitOf(commit), requestKey: "ticket-12/build" };
    const asked = await build(courier, wanted);
    expect([asked.status, asked.body.repeated, asked.body.requestKey]).toEqual([
      202,
      false,
      "ticket-12/build",
    ]);
    const made = await images.settled(asked.body);
    expect(made.requestKey).toBe("ticket-12/build");
    const name = commitImageName(commit, made.number);
    expect(made).toMatchObject({
      status: "succeeded",
      commit,
      origin: "api_key",
      originDetail: "courier",
      names: [{ name, moves: false }],
    });

    const version = { image: "app", build: made.number, requestKey: "ticket-12/deploy" };
    const deployed = await deploy(courier, version);
    expect([deployed.status, deployed.body.repeated]).toEqual([202, false]);
    const { id } = deployed.body;
    expect((await person.ended(id)).status).toBe("succeeded");
    expect(await running("main", name)).toBe(`${SOLD}:${name}`);
    expect((await courier<CheckedDeployDetail>("GET", `${CHECKED}/${id}`)).body).toMatchObject({
      made: { image: "app", build: made.number, commit },
      requestKey: "ticket-12/deploy",
    });

    const back = await revert(courier, id, { requestKey: "ticket-12/back" });
    expect([back.status, back.body.repeated]).toEqual([202, false]);
    expect((await person.ended(back.body.id)).status).toBe("succeeded");
    expect(await running("main", name)).toBe(`${SOLD}:main`);
    expect(await stop()).toMatchObject({ reason: "asked", serviceName: "web" });

    // It may do nothing more there, and is still told what each of the three became.
    const again = await build(courier, wanted);
    expect([again.status, again.body]).toMatchObject([202, { repeated: true, number: made.number }]);
    const deployedAgain = await deploy(courier, version);
    expect([deployedAgain.status, deployedAgain.body]).toMatchObject([202, { repeated: true, id }]);
    const backAgain = await revert(courier, id, { requestKey: "ticket-12/back" });
    expect([backAgain.status, backAgain.body]).toMatchObject([202, { repeated: true, id: back.body.id }]);
    expect(await refusalOf(build(courier, { ...wanted, requestKey: "ticket-13/build" }))).toEqual([
      409,
      "automation_off",
    ]);
    expect((await person.activity("service.checked-deploy")).length).toBe(1);
    expect((await person.activity("service.checked-revert")).length).toBe(1);
  });

  it("sends again under the same key what was refused for a time", async () => {
    const wanted = { ...commitOf(images.push("branch", "main")), requestKey: "ticket-14" };
    await person.turnProject(false);
    expect(await refusalOf(build(courier, wanted))).toEqual([409, "automation_off"]);
    expect(rowsOf(requestKeys)).toEqual([]);
    await person.turnProject(true);
    const asked = await build(courier, wanted);
    expect([asked.status, asked.body.repeated]).toEqual([202, false]);
  });
});

describe("a delivery pipeline and the choice of what is built and deployed", () => {
  it("builds nothing that no followed branch nor tag leads to", async () => {
    const proposed = images.push("branch", "feature/basket");
    expect(await refusalOf(build(courier, commitOf(proposed)))).toEqual([409, "commit_not_followed"]);
    expect(
      (await tried(build(courier, { ...commitOf(proposed), dryRun: true }))).reasons.map(({ code }) => code),
    ).toEqual(["commit_not_followed"]);
    // Once it is merged, it may.
    images.push("branch", "main", { commit: proposed });
    expect((await build(courier, commitOf(proposed))).status).toBe(202);
  });

  it.each([
    ["names of its own", BUILDS, { ref: { kind: "tag", name: "v1.0.0" }, names: ["stable"] }],
    ["a name somebody else gave", BUILDS, { ref: { kind: "tag", name: "v1.0.0" }, replace: true }],
    ["a branch, whose image takes over names", BUILDS, { ref: { kind: "branch", name: "main" } }],
    ["a Git tag, whose image does so too", BUILDS, { ref: { kind: "tag", name: "v1.0.0" } }],
    ["a tag", CHECKED, { tag: "main" }],
    ["a build without its cache", CHECKED, { force: true }],
  ])("chooses no %s, tried out or meant", async (_, path, body) => {
    for (const more of [{}, { dryRun: true }]) {
      expect(await refusalOf(courier("POST", path, { ...body, ...more }))).toEqual([403, "pipeline_key"]);
    }
  });

  it("takes back what it put in place itself, and nothing that anybody else did", async () => {
    const { number } = await builtByCourier();
    const version = { image: "app", build: number };
    const other = await person.pipelineKey(["shop"], "other");

    const { id: byPerson } = await person.done(CHECKED, version);
    expect(await refusalOf(revert(courier, byPerson))).toEqual([403, "not_its_own"]);
    const { id: byOther } = await person.done(CHECKED, { ...version, requestKey: "ticket-15" }, other);
    // Knowing its key gives the answer, and not the deployment.
    const again = await deploy(courier, { ...version, requestKey: "ticket-15" });
    expect([again.status, again.body]).toMatchObject([202, { repeated: true, id: byOther }]);
    for (const more of [{}, { dryRun: true }]) {
      expect(await refusalOf(revert(courier, byOther, more))).toEqual([403, "not_its_own"]);
    }
    expect(await refusalOf(revert(courier, "no-such-deployment"))).toEqual([403, "not_its_own"]);
    expect(await stop()).toBeNull();
    expect((await person.activity("service.checked-revert")).length).toBe(0);

    expect((await revert(other, byOther)).status).toBe(202);
  });
});

describe("a delivery pipeline that only tries", () => {
  it("is told all that holds it back at once, with what it would do, and leaves no trace", async () => {
    const { number } = await builtByCourier();
    const version = { image: "app", build: number };
    const actions = (await person.activity("service.checked-deploy")).length;

    const free = await tried(deploy(courier, { ...version, dryRun: true }));
    expect([free.wouldRun, free.reasons]).toEqual([true, []]);
    expect(free.steps.length).toBeGreaterThan(2);

    const held = heldInPlace(images.context);
    const { body: under } = await deploy(courier, version);
    await held.inPlace();
    await person.turn(false, hoursAround(images.deps.now()));
    await person.turnProject(false);
    const known = rowsOf(pipelineRequests);
    const { wouldRun, reasons, steps } = await tried(
      deploy(courier, { ...version, dryRun: true, requestKey: "ticket-16" }),
    );
    expect([wouldRun, reasons.map(({ code }) => code)]).toEqual([
      false,
      ["automation_off", "quiet_hours", "deployment_under_way", "checked_deploy_running"],
    ]);
    // All but the version to go back to, which by now is the one that is being put in place.
    expect(steps.slice(0, -1)).toEqual(free.steps.slice(0, -1));
    const commit = commitOf(images.push("branch", "main"));
    expect((await tried(build(courier, { ...commit, dryRun: true }))).reasons).toMatchObject([
      { code: "automation_off" },
    ]);

    expect(rowsOf(pipelineRequests)).toEqual(known);
    expect(rowsOf(requestKeys)).toEqual([]);
    expect(await person.activity("pipeline.refused")).toEqual([]);
    held.release();
    await person.ended(under.id);
    expect((await person.activity("service.checked-deploy")).length).toBe(actions + 1);
  });

  it("is refused what will never be let through just as if it meant it, and nobody hears of it", async () => {
    await person.declare("web", "production");
    expect(await refusalOf(deploy(courier, { dryRun: true }))).toEqual([403, "production"]);
    const key = await person.newKey({ name: "robot" });
    expect(await refusalOf(deploy(key, { dryRun: true }))).toEqual([403, "production"]);
    expect(await person.activity("pipeline.refused")).toEqual([]);
    expect(await refusalOf(deploy(courier, {}))).toEqual([403, "production"]);
    expect((await person.activity("pipeline.refused")).length).toBe(1);
  });
});

describe("a build that waits for a delivery pipeline", () => {
  /** What is asked for while another build keeps the server busy. */
  async function waiting(...asking: Send[]): Promise<ImageBuild> {
    const commit = commitOf(images.push("branch", "main"));
    const answers = [];
    for (const send of asking) {
      const { status, body } = await build(send, commit);
      expect(status, JSON.stringify(body)).toBe(202);
      answers.push(body);
    }
    const [first] = answers as [ImageBuild];
    expect(answers.map(({ number }) => number)).toEqual(answers.map(() => first.number));
    expect((await images.build(first.number)).status).toBe("waiting");
    return first;
  }

  it.each([
    ["they are turned off on the panel", () => person.turn(false)],
    ["they are turned off in its project", () => person.turnProject(false)],
    [
      "they are stopped by a version taken back",
      async () => {
        await person.done(`${WEB}/deploy`);
        await person.done(`${WEB}/releases/1/rollback`, { confirm: "web" });
      },
    ],
  ])("goes away once %s, and what a person wants stays", async (_, turnOff) => {
    const gate = holdBuilds(images.images);
    const building = await images.start({ kind: "tag", name: "v1.0.0" });
    await expect.poll(() => gate.begun.length).toBe(1);
    const alone = await waiting(courier);
    const shared = await waiting(courier, person.person);
    const mine = await waiting(person.person, courier);
    const kept = await images.start({ kind: "tag", name: "v1.1.0" });

    await turnOff();
    expect(await images.build(alone.number)).toMatchObject({
      status: "cancelled",
      problem: { code: "automation_off" },
    });
    for (const { number } of [shared, mine, kept]) {
      expect((await images.build(number)).status, String(number)).toBe("waiting");
    }
    gate.open();
    for (const each of [building, shared, mine, kept]) {
      expect((await images.settled(each)).status).toBe("succeeded");
    }
  });

  it("never gets in line when they are turned off while its repository is read", async () => {
    const commit = commitOf(images.push("branch", "main"));
    const before = images.deps.db.select().from(imageBuilds).all();
    let read = () => {};
    const reading = new Promise<void>((resolve) => {
      read = resolve;
    });
    let answer = () => {};
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    images.tools.handler = async ({ command, args }) => {
      if (command === "git" && args.includes("ls-remote")) {
        read();
        await answered;
      }
      return undefined;
    };
    const asking = build(courier, commit);
    await reading;
    await person.turn(false);
    answer();
    expect(await refusalOf(asking)).toEqual([409, "automation_off"]);
    expect(images.deps.db.select().from(imageBuilds).all()).toEqual(before);
  });

  it("doesn't go back in line once they are off, when a restart cut it short", async () => {
    const gate = holdBuilds(images.images);
    const { body: alone } = await build(courier, commitOf(images.push("branch", "main")));
    await expect.poll(() => gate.begun.length).toBe(1);
    await person.turnProject(false);
    images = await images.restarted();
    expect(await images.settled(alone)).toMatchObject({
      status: "cancelled",
      problem: { code: "automation_off" },
      digest: null,
    });
  });

  it("is still made after a restart as long as they are on", async () => {
    const gate = holdBuilds(images.images);
    const { body: wanted } = await build(courier, commitOf(images.push("branch", "main")));
    await expect.poll(() => gate.begun.length).toBe(1);
    images = await images.restarted();
    expect((await images.settled(wanted)).status).toBe("succeeded");
  });
});
