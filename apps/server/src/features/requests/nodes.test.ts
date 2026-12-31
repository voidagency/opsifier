import type {
  ActionEntry,
  CheckedDeployDetail,
  CheckedDeploysDocument,
  DryRunAnswer,
  ImageBuild,
} from "@opsifier/contract";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nodes } from "../../core/db/schema";
import { serviceUnavailable } from "../../core/errors";
import { apiErrorOf, call, TEST_ORIGIN } from "../../testing/harness";
import { type TestEngine, until } from "../../testing/nodes";
import { listActions } from "../actions/repo";
import { type Closing, type ImagePanel, openWithNode, REGISTRY } from "../images/testing";
import { RemoteNode } from "../nodes/remote";
import { refusalsOf } from "../pipeline/barrier";
import { busy, Callers, hoursAround, refusalOf, versionOf } from "../pipeline/testing";
import { insertMove } from "../project-move/repo";

/** Images are the panel's, and the service one of them is to run in is on another server. */

const SOLD = `${REGISTRY}/acme/shop`;
const WEB = "/projects/shop/services/web";
const CHECKED = `${WEB}/checked-deploys`;

type Asked = ActionEntry & { repeated?: boolean };

let closing: Closing;
let images: ImagePanel;
let far: TestEngine;
let person: Callers;
/** What the tag 1.1.0 leads to. */
let build: ImageBuild;

const deploy = (body: object) => person.person<Asked>("POST", CHECKED, body);
const deployments = async () => (await person.must<CheckedDeploysDocument>("GET", CHECKED)).items;
/** What that server did of its own, by type. */
const doneThere = (type: string) => listActions(far.context.deps.db, { limit: 100, types: [type] }).rows;
const running = () => versionOf(far.context, "shop_web", [`${SOLD}:main`, `${SOLD}:1.1.0`]);

/** The server does all that is asked of it, and the link goes before its answer gets here. */
function loseTheNextAnswer(): void {
  const send = RemoteNode.prototype.send;
  vi.spyOn(RemoteNode.prototype, "send").mockImplementationOnce(async function (this: RemoteNode, request) {
    const answer = await send.call(this, request);
    answer.resume();
    throw serviceUnavailable("node_unreachable", "The link went.");
  });
}

beforeEach(async () => {
  closing = [];
  ({ panel: images, far } = await openWithNode(closing));
  images.servesTo(far.context.docker);
  person = new Callers(images.app, images.admin);
  await person.must("PUT", "/nodes/far/server-purpose", { purpose: "staging" });
  await images.built({ kind: "branch", name: "main" });
  build = await images.built({ kind: "tag", name: "v1.1.0" });
  await person.deployed("web", `${SOLD}:main`, { node: "far" });
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of closing.reverse()) {
    await close();
  }
});

describe("a deployment of what a build made, on another server", () => {
  it("puts exactly that in place there, and says which build it was", async () => {
    const tried = await person.must<DryRunAnswer>("POST", CHECKED, {
      image: "app",
      build: build.number,
      dryRun: true,
    });
    expect(tried).toMatchObject({ wouldRun: true, reasons: [] });
    expect(tried.steps).toContain(`Put ${SOLD}:1.1.0 in place on shop/web`);
    expect(doneThere("service.checked-deploy")).toEqual([]);

    const { id, status, node, error } = await person.done(CHECKED, { image: "app", build: build.number });
    expect([status, node], error ?? "").toEqual(["succeeded", "far"]);
    expect(await running()).toBe(`${SOLD}:1.1.0`);
    expect(await person.must<CheckedDeployDetail>("GET", `${CHECKED}/${id}`)).toMatchObject({
      tag: "1.1.0",
      made: { image: "app", build: build.number, commit: build.commit },
    });
  });

  it("is refused here, before that server hears of it, for a build with nothing to deploy", async () => {
    const send = vi.spyOn(RemoteNode.prototype, "send");
    const asked = { image: "app", build: 99 };
    for (const more of [{}, { dryRun: true }]) {
      const refused = await deploy({ ...asked, ...more });
      expect([refused.status, apiErrorOf(refused).fields]).toEqual([
        400,
        { build: "The image app has no build 99" },
      ]);
    }
    const { digest } = build;
    images.deps.db.$client.exec(`UPDATE image_tags SET digest = 'sha256:other' WHERE digest = '${digest}'`);
    expect(await refusalOf(deploy({ image: "app", build: build.number }))).toEqual([409, "image_changed"]);
    expect(await person.must("POST", CHECKED, { image: "app", build: build.number, dryRun: true })).toEqual({
      dryRun: true,
      wouldRun: false,
      steps: [],
      reasons: [{ code: "image_changed", message: expect.stringContaining("No name leads to") }],
    });
    expect(send).not.toHaveBeenCalled();
  });

  it("takes the word of its panel for what that build made, and of nobody else", async () => {
    const made = {
      image: "app",
      build: build.number,
      commit: build.commit,
      digest: build.digest,
      names: [{ repository: SOLD, tag: "main" }],
    };
    for (const body of [
      { image: "app", build: build.number, made },
      { made },
      // Whatever else is wrong with it: nothing is passed on that this panel did not read.
      { image: "app", build: "1", made },
      { tag: "main", image: "app", build: build.number, made },
    ]) {
      expect(await refusalOf(deploy(body))).toEqual([400, "validation_failed"]);
    }
    expect(doneThere("service.checked-deploy")).toEqual([]);
    expect(await deployments()).toEqual([]);
  });
});

describe("a checked deployment that nobody can read", () => {
  /** What is answered to a body as it is written, slips included. */
  const written = async (service: string, rawBody: string, contentType: string) =>
    refusalOf(
      call(images.app, `/api/v1/projects/shop/services/${service}/checked-deploys`, {
        method: "POST",
        cookie: images.admin,
        origin: TEST_ORIGIN,
        headers: { "content-type": contentType },
        rawBody,
      }),
    );

  it.each([
    ["with a comma too many", '{"dryRun": true,}', "application/json", 400],
    ["that is a list", '[{"dryRun": true}]', "application/json", 400],
    ["that was cut short", '{"tag": "1.1.0", "dryRun": true', "application/json", 400],
    ["with nothing in it", "", "application/json", 400],
    ["with a field that has a slip in it", '{"tag": "1.1.0", "dryrun": true}', "application/json", 400],
    ["said to be text", '{"tag": "1.1.0"}', "text/plain", 415],
    ["said to be a JSON there is not", '{"tag": "1.1.0"}', "text/json", 415],
  ])("starts nothing there, no more than here: one %s", async (_, body, contentType, status) => {
    await person.deployed("here", `${SOLD}:main`);
    const here = await written("here", body, contentType);
    expect(here[0]).toBe(status);
    expect(await written("web", body, contentType)).toEqual(here);
    expect(await deployments()).toEqual([]);
    expect(doneThere("service.checked-deploy")).toEqual([]);
  });

  it("is something else than one that says nothing, which takes the settings the service has", async () => {
    const asked = await call<ActionEntry>(images.app, `/api/v1${CHECKED}`, {
      method: "POST",
      cookie: images.admin,
      origin: TEST_ORIGIN,
    });
    expect(asked.status).toBe(202);
    expect((await person.ended(asked.body.id)).status).toBe("succeeded");
  });
});

describe("a request that is only tried out, about another server", () => {
  const tried = async (send = person.person) => {
    const { status, body } = await send<DryRunAnswer>("POST", CHECKED, { tag: "1.1.0", dryRun: true });
    return [status, body.wouldRun, body.reasons?.map(({ code }) => code)];
  };

  it("is told when nobody can ask that server, or when it is of another version", async () => {
    expect(await tried()).toEqual([200, true, []]);
    images.deps.db.update(nodes).set({ version: "0.1.0" }).where(eq(nodes.name, "far")).run();
    expect(await tried()).toEqual([200, false, ["node_outdated"]]);
    expect(await refusalOf(deploy({ tag: "1.1.0" }))).toEqual([409, "node_outdated"]);
    images.deps.db.update(nodes).set({ version: images.deps.config.version }).run();
    await far.stop();
    expect(await tried()).toEqual([200, false, ["node_unreachable"]]);
    expect(await refusalOf(deploy({ tag: "1.1.0" }))).toEqual([503, "node_unreachable"]);
  });

  it("is told when its project is on the way to another one", async () => {
    const now = new Date(images.deps.now());
    insertMove(images.deps.db, {
      id: "move",
      projectName: "shop",
      fromNode: "far",
      toNode: null,
      step: "copy",
      createdAt: now,
      updatedAt: now,
    });
    expect(await tried()).toEqual([200, false, ["project_moving"]]);
    expect(await refusalOf(deploy({ tag: "1.1.0" }))).toEqual([409, "project_moving"]);
  });
});

describe("a request with a key to another server", () => {
  it("is done once, and answered by the panel even when that server is away", async () => {
    const wanted = { tag: "1.1.0", requestKey: "ticket-7" };
    const first = await deploy(wanted);
    expect([first.status, first.body.repeated, first.body.node]).toEqual([202, false, "far"]);
    await person.ended(first.body.id);
    await far.stop();
    const again = await deploy(wanted);
    expect([again.status, again.body]).toMatchObject([
      202,
      { id: first.body.id, status: "succeeded", node: "far", repeated: true },
    ]);
  });

  it("is done once when its first answer was lost on the way", async () => {
    const wanted = { tag: "1.1.0", requestKey: "ticket-8" };
    loseTheNextAnswer();
    expect(await refusalOf(deploy(wanted))).toEqual([503, "node_unreachable"]);
    const again = await deploy(wanted);
    expect([again.status, again.body.repeated]).toEqual([202, true]);
    expect(doneThere("service.checked-deploy").map(({ id }) => id)).toEqual([again.body.id]);
    // From then on the panel knows it by itself.
    const send = vi.spyOn(RemoteNode.prototype, "send").mockClear();
    expect((await deploy(wanted)).body).toMatchObject({ id: again.body.id, repeated: true });
    expect(send).not.toHaveBeenCalled();
    expect((await person.ended(again.body.id)).status).toBe("succeeded");
    expect(await running()).toBe(`${SOLD}:1.1.0`);
  });

  it("belongs to one request there as well", async () => {
    await person.done(CHECKED, { tag: "1.1.0", requestKey: "ticket-9" });
    images.deps.db.$client.exec("DELETE FROM request_keys");
    expect(await refusalOf(deploy({ tag: "main", requestKey: "ticket-9" }))).toEqual([409, "key_reused"]);
    expect((await deployments()).length).toBe(1);
  });
});

describe("a delivery pipeline that asks another server", () => {
  /** Once what the panel decided is known there. */
  const heardThere = (wanted: string[]) =>
    until(
      () => refusalsOf(far.context.deps, { projectName: "shop", serviceName: "web" }),
      (refusals) => refusals.join() === wanted.join(),
    );

  beforeEach(async () => {
    await person.turn(true);
    await person.turnProject(true);
    await person.declare("web", "staging");
    await heardThere([]);
  });

  it("is told once of each thing that holds it back, on whichever of the two it does", async () => {
    const courier = await person.pipelineKey();
    const wanted = { image: "app", build: build.number };
    await person.turn(true, hoursAround(images.deps.now()));
    await heardThere(["quiet_hours"]);
    const { status, body } = await courier<DryRunAnswer>("POST", CHECKED, { ...wanted, dryRun: true });
    expect([status, body.wouldRun, body.reasons.map(({ code }) => code)]).toEqual([
      200,
      false,
      ["quiet_hours"],
    ]);
    expect(body.steps).toContain(`Put ${SOLD}:1.1.0 in place on shop/web`);
    await person.turn(true);
    await heardThere([]);
    expect((await person.done(CHECKED, wanted, courier)).status).toBe("succeeded");
    expect(await running()).toBe(`${SOLD}:1.1.0`);
  });

  it("is told of all that holds it back here when that server is away", async () => {
    const courier = await person.pipelineKey();
    await person.turn(true, hoursAround(images.deps.now()));
    await far.stop();
    const { status, body } = await courier<DryRunAnswer>("POST", CHECKED, {
      image: "app",
      build: build.number,
      dryRun: true,
    });
    expect([status, body.wouldRun, body.steps, body.reasons.map(({ code }) => code)]).toEqual([
      200,
      false,
      [],
      ["quiet_hours", "node_unreachable"],
    ]);
  });

  it("finds its deployment again when the answer to it was lost", async () => {
    const courier = await person.pipelineKey();
    const wanted = { image: "app", build: build.number, requestKey: "ticket-10" };
    const release = busy(far.context);
    loseTheNextAnswer();
    expect(await refusalOf(courier("POST", CHECKED, wanted))).toEqual([503, "node_unreachable"]);
    // Nothing else starts until its end is known, and asking for the same again is no exception.
    expect(await refusalOf(courier("POST", CHECKED, wanted))).toEqual([409, "deployment_under_way"]);
    release();
    const again = await until(
      () => courier<Asked>("POST", CHECKED, wanted),
      ({ status }) => status === 202,
    );
    expect(again.body).toMatchObject({ repeated: true, status: "succeeded" });
    expect(doneThere("service.checked-deploy").map(({ id }) => id)).toEqual([again.body.id]);
    // It started that one, which it may take back.
    expect((await courier("POST", `${CHECKED}/${again.body.id}/revert`, { confirm: "web" })).status).toBe(
      202,
    );
  });
});
