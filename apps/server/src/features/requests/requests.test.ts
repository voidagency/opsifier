import type {
  ActionEntry,
  ActionPage,
  CheckedDeployDetail,
  CheckedDeploysDocument,
  DryRunAnswer,
  ImageBuild,
  ImageBuildPage,
  ImageSettings,
  SessionState,
} from "@opsifier/contract";
import { commitImageName } from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  apiErrorOf,
  type CallResult,
  call,
  TEST_EMAIL,
  TEST_ORIGIN,
  TEST_PASSWORD,
} from "../../testing/harness";
import { until } from "../../testing/nodes";
import { findImage } from "../images/repo";
import { simulatedCommit } from "../images/simulated";
import { holdBuilds, type ImagePanel, openWithImage, REGISTRY } from "../images/testing";
import { busy as busyOn, Callers, refusalOf } from "../pipeline/testing";
import { findService } from "../services/repo";
import { pruneRequestKeys } from "./repo";

const REPOSITORY = "acme/shop";
const SOLD = `${REGISTRY}/${REPOSITORY}`;
const IMAGE = "/projects/shop/images/app";
const BUILDS = `${IMAGE}/builds`;
const WEB = "/projects/shop/services/web";
const CHECKED = `${WEB}/checked-deploys`;
const DAY_MS = 24 * 60 * 60 * 1000;

let images: ImagePanel;
let person: Callers;

type Built = ImageBuild & { repeated?: boolean };
type Asked = ActionEntry & { repeated?: boolean };

const build = (body: object) => person.person<Built>("POST", BUILDS, body);
const commitOf = (name: string) => ({ ref: { kind: "commit", name } });
const allBuilds = async () => (await person.must<ImageBuildPage>("GET", BUILDS)).items;
const deploy = (body: object) => person.person<Asked>("POST", CHECKED, body);
const deployments = async () => (await person.must<CheckedDeploysDocument>("GET", CHECKED)).items;
const everyAction = async () => (await person.must<ActionPage>("GET", "/actions?limit=100")).items;
const codesOf = ({ body }: CallResult<unknown>) => (body as DryRunAnswer).reasons.map(({ code }) => code);

/** The names a build gave, with what became of each. */
const namesOf = ({ names }: ImageBuild) =>
  names.map(({ name, moves, outcomes }) => [name, moves, outcomes[SOLD]]);

async function made(body: object): Promise<ImageBuild> {
  const { status, body: asked } = await build(body);
  expect(status, JSON.stringify(asked)).toBe(202);
  const done = await images.settled(asked);
  expect(done.status, done.problem?.message).toBe("succeeded");
  return done;
}

/** A site that runs what the branch main gave. */
async function openSite(): Promise<ImageBuild> {
  const first = await made({ ref: { kind: "branch", name: "main" } });
  await person.deployed("web", `${SOLD}:main`);
  return first;
}

/** Changes the rules of the image, and nothing else of it. */
async function saveRules(
  change: (rules: ImageSettings["rules"]) => Partial<ImageSettings["rules"][number]>[],
) {
  const { rules, targets } = await person.must<ImageSettings>("GET", `${IMAGE}/settings`);
  await person.must("PUT", IMAGE, {
    source: { type: "github", repository: REPOSITORY },
    targets: targets.map(({ destination, repository }) => ({ destination: destination.id, repository })),
    rules: change(rules).map(({ id, on, pattern, tags, dockerfile, stage }) => ({
      id,
      on,
      pattern,
      tags,
      ...(dockerfile ? { dockerfile } : {}),
      ...(stage ? { stage } : {}),
    })),
  });
}

/** A session lasts hours, and what a panel remembers of requests lasts months. */
async function signInAgain(): Promise<string> {
  const { status, cookie } = await call<SessionState>(images.app, "/api/v1/auth/login", {
    method: "POST",
    body: { email: TEST_EMAIL, password: TEST_PASSWORD },
    origin: TEST_ORIGIN,
  });
  expect(status).toBe(200);
  return cookie as string;
}

/** Keeps the service busy, so that what is asked next waits for its turn. */
const busy = () => busyOn(images.context, "web", "service.restart");
const sql = (statement: string) => images.deps.db.$client.exec(statement);

const savedImage = () => {
  const source = findService(images.deps.db, "shop", "web")?.spec.source;
  return source?.type === "image" ? source.image : null;
};
/** What runs, by its digest. */
const running = async () => {
  const image = (await images.context.docker.inspectService("shop_web"))?.spec.TaskTemplate.ContainerSpec
    .Image;
  return image?.split("@")[1] ?? image;
};

beforeEach(async () => {
  images = await openWithImage();
  images.servesTo(images.context.docker);
  person = new Callers(images.app, images.admin);
  await person.serverStages();
});

afterEach(() => images.context.close());

describe("a commit asked for without a name", () => {
  it("is built by the rule of the branch it is on, and named after itself and its build", async () => {
    await saveRules((rules) =>
      rules.map((rule) => (rule.on === "branch" ? { ...rule, stage: "site" } : rule)),
    );
    await made({ ref: { kind: "tag", name: "v1.0.0" } });
    const commit = images.push("branch", "main");

    const done = await made(commitOf(commit));
    expect(done).toMatchObject({
      number: 2,
      commit,
      recipe: { stage: "site" },
      ref: { kind: "commit", name: commit },
    });
    const name = commitImageName(commit, 2);
    expect(name).toBe(`commit-${commit.slice(0, 12)}-2`);
    expect(namesOf(done)).toEqual([[name, false, "done"]]);
    expect(images.registry().tags(REPOSITORY)).toMatchObject({ [name]: done.digest });
    // The branch still leads where it did: nobody asked for it to be built.
    expect(images.registry().tags(REPOSITORY).main).toBeUndefined();
  });

  it("can be one a branch has left since, as long as the panel saw it there", async () => {
    // What was there before its first look is no news.
    await images.looksLater();
    const seen = images.push("branch", "main");
    await images.looksLater(6);
    const last = await until(allBuilds, (builds) => builds.some(({ commit }) => commit === seen));
    expect(last.find(({ commit }) => commit === seen)?.ref).toEqual({ kind: "branch", name: "main" });
    images.push("branch", "main");
    await images.looksLater(6);
    expect((await build(commitOf(seen))).status).toBe(202);
  });

  it.each([
    ["nowhere", () => simulatedCommit("a proposal")],
    ["on a branch that no rule takes", () => images.push("branch", "feature/basket")],
    ["on a tag that no rule takes", () => images.push("tag", "nightly")],
  ])("is refused when it is %s, whoever asks", async (_, find) => {
    const commit = find();
    const refused = await build(commitOf(commit));
    expect([refused.status, apiErrorOf(refused).code]).toEqual([409, "commit_not_followed"]);
    expect(apiErrorOf(refused).message).toContain(commit.slice(0, 12));
    expect(await allBuilds()).toEqual([]);
    // Somebody who says what it is called takes it upon themselves, as before.
    expect((await build({ ...commitOf(commit), names: ["proposal"] })).status).toBe(202);
  });

  it("is built once however often it is asked for while it waits, and again under a new name after", async () => {
    const commit = images.push("branch", "main");
    const gate = holdBuilds(images.images);
    const [first, second] = [await build(commitOf(commit)), await build(commitOf(commit))];
    // The first began at once, so the next two are the same one that waits.
    const third = await build(commitOf(commit));
    expect(second.body.number).toBe(third.body.number);
    gate.open();
    const names = [];
    for (const { body } of [first, third]) {
      names.push(...namesOf(await images.settled(body)).map(([name]) => name));
    }
    const numbers = [...new Set([first, third].map(({ body }) => body.number))];
    expect([...new Set(names)]).toEqual(numbers.map((number) => commitImageName(commit, number)));

    const again = await person.person<ImageBuild>("POST", `${BUILDS}/${third.body.number}/retry`);
    expect(again.status, JSON.stringify(again.body)).toBe(202);
    const done = await images.settled(again.body);
    expect(namesOf(done)).toEqual([[commitImageName(commit, done.number), false, "done"]]);
    expect(names).not.toContain(commitImageName(commit, done.number));
  });

  it("follows the rules of its image while it waits, and goes away with the one that took it", async () => {
    const gate = holdBuilds(images.images);
    const [first, second] = [images.push("branch", "other"), images.push("branch", "main")];
    await build({ ...commitOf(first), names: ["first"] });
    const { body: waiting } = await build(commitOf(second));
    expect(waiting.status).toBe("waiting");

    await saveRules((rules) => rules.map((rule) => ({ ...rule, dockerfile: "docker/site" })));
    expect(await images.build(waiting.number)).toMatchObject({
      status: "waiting",
      recipe: { dockerfile: "docker/site" },
      names: [{ name: commitImageName(second, waiting.number) }],
    });
    await saveRules((rules) => rules.filter(({ on }) => on === "tag"));
    expect(await images.build(waiting.number)).toMatchObject({
      status: "cancelled",
      problem: { code: "rules_changed" },
    });
    gate.open();
  });
});

describe("a request with a key", () => {
  it("starts one thing however often it is sent, and is answered with what that became", async () => {
    const ask = { ref: { kind: "branch", name: "main" }, requestKey: "ticket-42/build" } as const;
    const first = await build(ask);
    expect([first.status, first.body.repeated]).toEqual([202, false]);
    await images.settled(first.body);

    // The order of its fields and a box left alone change nothing of what it asks for.
    const again = await build({
      requestKey: ask.requestKey,
      fresh: false,
      ref: { name: "main", kind: "branch" },
    });
    expect(again.status).toBe(202);
    expect(again.body).toMatchObject({ number: first.body.number, status: "succeeded", repeated: true });
    expect(await allBuilds()).toHaveLength(1);

    // Without a key, nothing says that it is the same one.
    const { body: other } = await build({ ref: ask.ref });
    expect(other.number).toBe(first.body.number + 1);
    expect(other).not.toHaveProperty("repeated");
  });

  it("starts one thing when it comes twice at the same moment", async () => {
    const ask = { ref: { kind: "tag", name: "v1.0.0" }, requestKey: "twice" };
    const answers = await Promise.all([build(ask), build(ask), build(ask)]);
    expect(answers.map(({ status }) => status)).toEqual([202, 202, 202]);
    expect(new Set(answers.map(({ body }) => body.number)).size).toBe(1);
    expect(answers.filter(({ body }) => body.repeated === false)).toHaveLength(1);
    expect(await allBuilds()).toHaveLength(1);
  });

  it("is told its own key again, when others asked for the same build with theirs", async () => {
    const gate = holdBuilds(images.images);
    images.push("branch", "main");
    const { body: busy } = await build({ ref: { kind: "branch", name: "main" } });
    const ask = { ref: { kind: "tag", name: "v1.0.0" } };
    const { body: waiting } = await build(ask);
    for (const requestKey of ["one", "two", "one", "two"]) {
      const { body } = await build({ ...ask, requestKey });
      expect(body, requestKey).toMatchObject({ number: waiting.number, requestKey });
      // Apart, so that the first of them can be told.
      images.context.advance(1000);
    }
    expect((await images.build(waiting.number)).requestKey).toBe("one");
    gate.open();
    await images.settled(busy);
    await images.settled(waiting);
  });

  it("is refused when its key belongs to another request of the project", async () => {
    await build({ ref: { kind: "branch", name: "main" }, requestKey: "one" });
    const other = await build({ ref: { kind: "tag", name: "v1.0.0" }, requestKey: "one" });
    expect([other.status, apiErrorOf(other).code]).toEqual([409, "key_reused"]);
    expect(apiErrorOf(other).fields).toEqual({ requestKey: "Already used for another request" });
    expect(await allBuilds()).toHaveLength(1);
    expect(await refusalOf(build({ ref: { kind: "branch", name: "main" }, requestKey: "é" }))).toEqual([
      400,
      "validation_failed",
    ]);
  });

  it("can be sent again once what refused it is gone", async () => {
    const commit = simulatedCommit("not merged yet");
    const ask = { ...commitOf(commit), requestKey: "merge-7" };
    expect(await refusalOf(build(ask))).toEqual([409, "commit_not_followed"]);
    images.push("branch", "main", { commit });
    expect((await build(ask)).body).toMatchObject({ commit, repeated: false });
  });

  it("is known after a restart, and forgotten after ninety days", async () => {
    const ask = { ref: { kind: "branch", name: "main" }, requestKey: "kept" };
    const first = await build(ask);
    await images.settled(first.body);
    images = await images.restarted();
    person = new Callers(images.app, images.admin);
    expect((await build(ask)).body).toMatchObject({ number: first.body.number, repeated: true });

    images.context.advance(89 * DAY_MS);
    person = new Callers(images.app, await signInAgain());
    expect((await build(ask)).body).toMatchObject({ repeated: true });
    images.context.advance(2 * DAY_MS);
    person = new Callers(images.app, await signInAgain());
    expect((await build(ask)).body).toMatchObject({ number: first.body.number + 1, repeated: false });
  });

  it("says so when nothing tells any more what it became", async () => {
    const ask = { ref: { kind: "branch", name: "main" }, requestKey: "old" };
    const { body } = await build(ask);
    await images.settled(body);
    const image = findImage(images.deps.db, "shop", "app");
    sql(`DELETE FROM image_builds WHERE image_id = '${image?.id}'`);
    const again = await build(ask);
    expect([again.status, apiErrorOf(again).code]).toEqual([409, "already_asked"]);
    pruneRequestKeys(images.deps.db, new Date(images.deps.now() + 1));
    expect((await build(ask)).status).toBe(202);
  });

  it("deploys once, and takes back once", async () => {
    await openSite();
    await made({ ref: { kind: "tag", name: "v1.0.0" } });
    const ask = { tag: "1.0.0", requestKey: "release" };
    const first = await deploy(ask);
    expect([first.status, first.body.repeated]).toEqual([202, false]);
    expect((await person.ended(first.body.id)).status).toBe("succeeded");
    const again = await deploy(ask);
    expect(again.body).toMatchObject({ id: first.body.id, status: "succeeded", repeated: true });
    expect(await deployments()).toHaveLength(1);

    const back = { confirm: "web", requestKey: "back" };
    const revert = () => person.person<Asked>("POST", `${CHECKED}/${first.body.id}/revert`, back);
    const { body } = await revert();
    expect((await person.ended(body.id)).status).toBe("succeeded");
    // It could not be asked for now: there is nothing left to take back.
    expect((await revert()).body).toMatchObject({ id: body.id, repeated: true });
    expect(await refusalOf(deploy({ ...ask, requestKey: "back" }))).toEqual([409, "key_reused"]);
  });

  it("is never done for having been sent as something else than JSON", async () => {
    await openSite();
    const before = await everyAction();
    for (const said of [{ dryRun: true }, { requestKey: "one" }]) {
      const answer = call(images.app, `/api/v1${CHECKED}`, {
        method: "POST",
        cookie: images.admin,
        origin: TEST_ORIGIN,
        headers: { "content-type": "application/x-www-form-urlencoded" },
        rawBody: JSON.stringify(said),
      });
      expect(await refusalOf(answer)).toEqual([400, "not_json"]);
    }
    expect(await everyAction()).toEqual(before);
  });
});

describe("a request that is only tried out", () => {
  it("says what a build would do, and builds nothing", async () => {
    const commit = images.push("branch", "main");
    const before = await everyAction();
    const tried = await person.person<DryRunAnswer>("POST", BUILDS, { ...commitOf(commit), dryRun: true });
    expect(tried).toMatchObject({ status: 200, body: { dryRun: true, wouldRun: true, reasons: [] } });
    expect(tried.body.steps).toEqual([
      `Read acme/shop at ${commit.slice(0, 12)}, where the branch main leads or led`,
      "Build Dockerfile for linux/amd64 on the server main",
      `Give it the name ${commitImageName(commit, 1)} in ${SOLD}`,
    ]);
    expect(await allBuilds()).toEqual([]);
    expect(await everyAction()).toEqual(before);

    const done = await made(commitOf(commit));
    const { body } = await person.person<DryRunAnswer>("POST", BUILDS, { ...commitOf(commit), dryRun: true });
    expect(body.steps[1]).toBe(
      `Use the image that build ${done.number} made of it, as long as every registry still has it`,
    );
  });

  it("gives what time or somebody can change as a reason, and refuses what will never pass", async () => {
    const lost = await build({ ...commitOf(simulatedCommit("nobody's")), dryRun: true });
    expect([lost.status, codesOf(lost)]).toEqual([200, ["commit_not_followed"]]);
    expect(lost.body).toMatchObject({ wouldRun: false, steps: [] });
    images.push("branch", "feature/basket");
    for (const asked of [
      { ref: { kind: "branch", name: "feature/basket" } },
      { ref: { kind: "commit", name: "not a commit" } },
      { ref: { kind: "tag", name: "v1.0.0" }, names: ["Not A Name"] },
    ]) {
      const refused = await refusalOf(build(asked));
      expect(refused[0]).toBe(400);
      expect(await refusalOf(build({ ...asked, dryRun: true }))).toEqual(refused);
    }
    expect(await allBuilds()).toEqual([]);
  });

  it("leaves nothing behind of a repository that does not answer", async () => {
    images.connectGithub();
    const seen = async () => {
      const { items, troubles } = await images.list();
      return [items.map(({ repositoryProblem }) => repositoryProblem), troubles];
    };
    const before = await seen();
    images.images.unreachable.add("github.com");
    const commit = commitOf(simulatedCommit("unseen"));
    for (const asked of [{ ref: { kind: "branch", name: "main" } }, commit]) {
      const tried = await build({ ...asked, dryRun: true });
      expect([tried.status, codesOf(tried)]).toEqual([200, ["repository_host_unreachable"]]);
      expect(await seen()).toEqual(before);
    }
    // One that is meant says so to whoever looks at the image next.
    expect(await refusalOf(build(commit))).toEqual([409, "repository_host_unreachable"]);
    expect(await seen()).not.toEqual(before);
  });

  it("says what a deployment would do, and touches nothing", async () => {
    await openSite();
    const { number } = await made({ ref: { kind: "tag", name: "v1.1.0" } });
    const [before, runs] = [await everyAction(), await running()];
    const tried = await deploy({ image: "app", build: number, dryRun: true });
    expect(tried).toMatchObject({ status: 200, body: { wouldRun: true, reasons: [] } });
    expect((tried.body as unknown as DryRunAnswer).steps).toEqual([
      "Open / of web, on a computer's screen and on a phone's",
      `Put ${SOLD}:1.1.0 in place on shop/web`,
      "Open the same pages again, and compare",
      "Go back to version 1, if a page gets worse or a script fails",
    ]);
    expect([await everyAction(), await running()]).toEqual([before, runs]);
    expect(await deployments()).toEqual([]);

    const release = busy();
    const { body: first } = await deploy({});
    const held = await deploy({ image: "app", build: number, dryRun: true });
    expect([held.status, codesOf(held)]).toEqual([200, ["checked_deploy_running"]]);
    release();
    await person.ended(first.id);
  });

  it("says what taking a version back would do, and that its key was used", async () => {
    await openSite();
    await made({ ref: { kind: "tag", name: "v1.1.0" } });
    const ask = { tag: "1.1.0", requestKey: "tried" };
    const { id } = await person.done(CHECKED, ask);
    const again = await deploy({ ...ask, dryRun: true });
    expect([again.status, codesOf(again)]).toEqual([200, ["already_asked"]]);

    const tried = await person.person<DryRunAnswer>("POST", `${CHECKED}/${id}/revert`, {
      confirm: "web",
      dryRun: true,
    });
    expect(tried.body).toEqual({
      dryRun: true,
      wouldRun: true,
      reasons: [],
      steps: [
        `Put version 1 of shop/web back in place of ${SOLD}:1.1.0`,
        "Open its pages again, and say whether they are as before",
      ],
    });
    expect(savedImage()).toBe(`${SOLD}:1.1.0`);
  });
});

describe("a deployment of what a build made", () => {
  it("puts exactly that in place, and says which build it was", async () => {
    await openSite();
    const commit = images.push("branch", "main");
    const { number, digest } = await made(commitOf(commit));
    const { id, status, error, title } = await person.done(CHECKED, { image: "app", build: number });
    expect(status, error ?? "").toBe("succeeded");
    const name = commitImageName(commit, number);
    expect(title).toBe(`Deploy shop/web at ${name} and check it`);
    expect(await running()).toBe(digest);
    expect(savedImage()).toBe(`${SOLD}:${name}`);
    expect(await person.must<CheckedDeployDetail>("GET", `${CHECKED}/${id}`)).toMatchObject({
      tag: name,
      made: { image: "app", build: number, commit },
    });
  });

  it("holds a service to exactly that image, when its own was held to one by its digest", async () => {
    const first = await openSite();
    await person.must("PUT", `${WEB}/source`, { image: `${SOLD}:main@${first.digest}` });
    expect((await person.done(`${WEB}/deploy`)).status).toBe("succeeded");
    const commit = images.push("branch", "main");
    const { number, digest } = await made(commitOf(commit));
    const { id, status, error } = await person.done(CHECKED, { image: "app", build: number });
    expect(status, error ?? "").toBe("succeeded");
    const name = commitImageName(commit, number);
    expect([await running(), savedImage()]).toEqual([digest, `${SOLD}:${name}@${digest}`]);
    expect(await person.must<CheckedDeployDetail>("GET", `${CHECKED}/${id}`)).toMatchObject({ tag: name });

    // Taken back, it is held to the one from before.
    await person.done(`${CHECKED}/${id}/revert`, { confirm: "web" });
    expect([await running(), savedImage()]).toEqual([first.digest, `${SOLD}:main@${first.digest}`]);
  });

  it("goes by a name that will not change, when the build gave one", async () => {
    await openSite();
    const { number } = await made({ ref: { kind: "tag", name: "v1.1.1" } });
    await person.done(CHECKED, { image: "app", build: number });
    expect(savedImage()).toBe(`${SOLD}:1.1.1`);
  });

  it("is refused while that build has nothing to deploy, or for one there is not", async () => {
    await openSite();
    const gate = holdBuilds(images.images);
    const { body } = await build({ ref: { kind: "tag", name: "v1.0.0" } });
    expect(await refusalOf(deploy({ image: "app", build: body.number }))).toEqual([409, "build_not_done"]);
    await expect.poll(() => gate.begun.length).toBe(1);
    gate.release({ exitCode: 1, tail: ["no space left"] });
    await images.settled(body);
    const failed = await deploy({ image: "app", build: body.number });
    expect([failed.status, apiErrorOf(failed).message]).toEqual([
      409,
      `Build ${body.number} of app did not succeed: there is nothing of it to deploy.`,
    ]);
    for (const [asked, field] of [
      [{ image: "app", build: 99 }, "build"],
      [{ image: "nothing", build: 1 }, "image"],
      [{ image: "app" }, "build"],
      [{ image: "app", build: 1, tag: "main" }, "tag"],
    ] as const) {
      const refused = await deploy(asked);
      expect([refused.status, Object.keys(apiErrorOf(refused).fields ?? {})]).toEqual([400, [field]]);
    }
    expect(await deployments()).toEqual([]);
  });

  it("is refused to a service that runs another image", async () => {
    const { number } = await made({ ref: { kind: "branch", name: "main" } });
    images.context.docker.askRegistry = () => undefined;
    await person.deployed("web", "nginx:1.26");
    const refused = await deploy({ image: "app", build: number });
    expect([refused.status, apiErrorOf(refused).code]).toEqual([409, "other_image"]);
    expect(savedImage()).toBe("nginx:1.26");
  });

  it("puts nothing in place once its name was given to another image", async () => {
    const first = await openSite();
    const { number, digest } = await made({ ref: { kind: "tag", name: "v1.1.0" } });
    const runs = await running();
    const release = busy();
    const { body } = await deploy({ image: "app", build: number });
    // Somebody else writes to that registry, and this panel knows nothing of it.
    images.registry().name(REPOSITORY, "1.1.0", first.digest ?? "");
    release();
    const { status, error } = await person.ended(body.id);
    expect(status).toBe("failed");
    expect(error).toContain(`and not ${digest}, which was asked for`);
    expect([await running(), savedImage()]).toEqual([runs, `${SOLD}:main`]);
    expect((await deployments())[0]).toMatchObject({ status: "failed" });

    // What this panel gives to another build itself, it knows at once.
    const branch = await made({ ref: { kind: "branch", name: "main" }, fresh: true });
    expect(branch.digest).not.toBe(first.digest);
    sql(`UPDATE image_tags SET digest = '${branch.digest}' WHERE digest = '${digest}'`);
    expect(await refusalOf(deploy({ image: "app", build: number }))).toEqual([409, "image_changed"]);
  });

  it("takes nobody's word for what a build made", async () => {
    await openSite();
    const { number, commit, digest } = await made({ ref: { kind: "tag", name: "v1.1.0" } });
    const told = {
      image: "app",
      build: number,
      made: { image: "app", build: number, commit, digest, names: [{ repository: SOLD, tag: "main" }] },
    };
    const refused = await deploy(told);
    expect([refused.status, apiErrorOf(refused).fields]).toEqual([
      400,
      { made: "Not a field this request accepts" },
    ]);
  });
});
