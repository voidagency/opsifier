import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ActionEntry,
  type AskedImageBuild,
  type CheckedDeployDetail,
  type CheckedDeploysDocument,
  type CreatedApiKey,
  commitImageName,
  type DryRunAnswer,
  type ImageBuild,
  type ImageBuildPage,
  type PipelineProjectList,
  type PipelineSettings,
  type ProjectPipeline,
} from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  holdBuilds,
  type ImagePanel,
  openWithImage,
  REGISTRY,
} from "../../../apps/server/src/features/images/testing";
import { Callers, writeSheet } from "../../../apps/server/src/features/pipeline/testing";
import { listenOnLoopback } from "../../../apps/server/src/testing/harness";
import { until } from "../../../apps/server/src/testing/nodes";
import { type CliResult, cliFor, errorOf, jsonOf, type TestedCli } from "./testing";

/** What the program of a delivery pipeline does from a command line, with a key that does nothing else. */

let images: ImagePanel;
let person: Callers;
let server: Awaited<ReturnType<typeof listenOnLoopback>>;
let folder: string;
let cli: TestedCli;
/** The same command line with an ordinary key, which builds branches and tags as well. */
let office: TestedCli;
let key: string;

const run = (...argv: string[]): Promise<CliResult> => {
  // A copy is named after when it was taken, and the clock of a test only moves when told to.
  images.context.advance(1000);
  return cli.run(argv);
};
const textOf = async (...argv: string[]) => {
  const { code, stdout, stderr } = await run(...argv, "--text");
  expect(code, stderr).toBe(0);
  return stdout;
};
const french = () => ({ env: { LANG: "fr_FR.UTF-8", OPSIFIER_URL: server.url, OPSIFIER_API_KEY: key } });
const buildsOf = async () => jsonOf<ImageBuildPage>(await run("builds", "shop/app")).items;

beforeEach(async () => {
  images = await openWithImage();
  images.servesTo(images.context.docker);
  person = new Callers(images.app, images.admin);
  await person.serverStages();
  await images.built({ kind: "branch", name: "main" });
  await person.deployed("web", `${REGISTRY}/acme/shop:main`);
  await person.declare("web", "staging");
  await person.turnProject(true);
  await person.turn(true);
  const created = await person.must<CreatedApiKey>("POST", "/me/api-keys", {
    name: "courier",
    level: "write",
    projects: ["shop"],
    pipeline: true,
  });
  key = created.token;
  server = await listenOnLoopback(images.app);
  folder = await mkdtemp(join(tmpdir(), "opsifier-pipeline-"));
  cli = cliFor({ url: server.url, key }, folder, async () => undefined);
  const ordinary = await person.must<CreatedApiKey>("POST", "/me/api-keys", {
    name: "office",
    level: "write",
  });
  office = cliFor({ url: server.url, key: ordinary.token }, folder, async () => undefined);
});

afterEach(async () => {
  await server.close();
  await images.context.close();
  await rm(folder, { recursive: true, force: true });
});

describe("opsifier pipeline", () => {
  it("says whether pipelines may act, at which hours, and in which projects", async () => {
    const settings = jsonOf<PipelineSettings>(await run("pipeline"));
    expect(settings).toMatchObject({ on: true, projects: [{ projectName: "shop", staging: ["web"] }] });
    const open = await textOf("pipeline");
    expect(open).toContain("They may act at any hour.");
    expect(open).toMatch(/^shop +on +web +-$/m);

    await person.save({
      on: false,
      quietHours: { days: [1, 6], from: "08:00", to: "19:00", timeZone: "Europe/Paris" },
    });
    const closed = await textOf("pipeline");
    expect(closed).toContain("off on this panel");
    expect(closed).toContain("on Monday, Saturday from 08:00 to 19:00 (Europe/Paris)");
    expect(closed).toMatch(/^shop +on, off on the panel +web +-$/m);
    expect((await cli.run(["pipeline", "--text"], french())).stdout).toContain(
      "le lundi, samedi de 08:00 à 19:00",
    );
  });

  it("says what each service is for, its image, and what holds a pipeline back", async () => {
    await person.must("POST", "/projects/shop/services", { name: "admin" });
    await person.declare("admin", "production");
    const pipeline = jsonOf<ProjectPipeline>(await run("pipeline", "shop"));
    expect(pipeline.services.map(({ serviceName, image }) => [serviceName, image])).toEqual([
      ["admin", null],
      ["web", "app"],
    ]);
    const text = await textOf("pipeline", "shop");
    expect(text).toContain("Delivery pipelines may act in shop.");
    expect(text).toMatch(/^admin +main +production +- +it is in production$/m);
    expect(text).toMatch(/^web +main +staging +app/m);

    await person.turnProject(false);
    expect(await textOf("pipeline", "shop")).toContain("Delivery pipelines are off in shop.");
  });

  it("finds the project of a repository, or of a tracker", async () => {
    writeSheet(images.deps, "shop", { trackerProjects: ["boutique"] });
    for (const flags of [
      ["--repository", "https://github.com/acme/shop.git"],
      ["--tracker", "boutique"],
    ]) {
      const { items } = jsonOf<PipelineProjectList>(await run("pipeline", ...flags));
      expect(items.map(({ projectName }) => projectName)).toEqual(["shop"]);
      expect(await textOf("pipeline", ...flags)).toMatch(/^shop +on +web +- +app$/m);
    }
    expect(await textOf("pipeline", "--repository", "acme/other")).toContain("No project in reach");

    const mixed = await run("pipeline", "shop", "--tracker", "boutique");
    expect([mixed.code, errorOf(mixed).message]).toEqual([
      2,
      "opsifier pipeline <project> takes no --tracker.",
    ]);
  });
});

describe("opsifier builds", () => {
  it("builds a commit, follows it to its end, and starts nothing twice under the same key", async () => {
    const commit = images.push("branch", "main");
    const argv = ["builds", "start", "shop/app", "--commit", commit, "--request-key", "ticket-12/build"];
    const built = await run(...argv);
    expect(built.code, built.stderr).toBe(0);
    const build = jsonOf<ImageBuild>(built);
    const name = commitImageName(commit, build.number);
    expect(build).toMatchObject({
      status: "succeeded",
      commit,
      requestKey: "ticket-12/build",
      names: [{ name }],
    });

    const again = jsonOf<AskedImageBuild>(await run(...argv, "--detach"));
    expect(again).toMatchObject({ number: build.number, repeated: true });
    expect(await textOf(...argv, "--detach")).toContain(`asked for before, as build #${build.number}`);
    expect((await buildsOf()).map(({ number }) => number)).toEqual([2, 1]);

    const listed = await textOf("builds", "shop/app");
    expect(listed).toMatch(new RegExp(`^2 +succeeded +- +${commit.slice(0, 12)} +${name} `, "m"));
    expect(listed).toMatch(/^1 +succeeded +main /m);
    const one = await textOf("builds", "shop/app", "2");
    for (const said of [name, `commit ${commit}`, "ticket-12/build", "api_key, courier", "opsifier action"]) {
      expect(one).toContain(said);
    }
  });

  it("says when an image weighs much more than the one before", async () => {
    images.images.layers = [...images.images.layers, 400_000_000];
    images.push("branch", "main");
    await images.built({ kind: "branch", name: "main" });
    expect(await textOf("builds", "shop/app", "1")).not.toContain("than the image before");
    expect(await textOf("builds", "shop/app", "2")).toMatch(
      /Size +517\.0 MB, 400\.0 MB more than the image before/i,
    );
  });

  it("shows its output as it comes, and starts one and leaves when told to", async () => {
    images.push("branch", "main");
    const followed = await office.run(["builds", "start", "shop/app", "--branch", "main", "--text"]);
    expect(followed.code, followed.stderr).toBe(0);
    expect(followed.stdout).toContain("Build #2 of shop/app. Stopping here leaves it going on.");
    const { log } = await images.finished({ id: (await images.build(2)).actionId as string });
    expect(log).not.toBe("");
    expect(followed.stdout).toContain(log.trimEnd());

    images.push("tag", "v1.2.3");
    const start = ["builds", "start", "shop/app", "--tag", "v1.2.3", "--detach", "--text"];
    // It takes over names that others may be set to, which is not for the key of a pipeline.
    const refused = await run(...start, "--json");
    expect([refused.code, errorOf(refused).code]).toEqual([4, "pipeline_key"]);
    const left = await office.run(start);
    expect(left.stdout).toBe("shop/app: build #3 asked for.\nIts state: opsifier builds shop/app 3\n");
    await images.settled({ number: 3, imageName: "app" });
  });

  it("says what a build would do, and builds nothing", async () => {
    const commit = images.push("branch", "main");
    const argv = ["builds", "start", "shop/app", "--commit", commit, "--dry-run"];
    const tried = jsonOf<DryRunAnswer>(await run(...argv));
    expect(tried).toMatchObject({ dryRun: true, wouldRun: true, reasons: [] });
    const text = await textOf(...argv);
    expect(text).toContain("It would go ahead now. Nothing was done.");
    for (const step of tried.steps) {
      expect(text).toContain(`  - ${step}`);
    }

    await person.turnProject(false);
    const held = await textOf(...argv);
    expect(held).toContain("It would not go ahead now.");
    expect(held).toContain("In the way:");
    expect(await buildsOf()).toHaveLength(1);
  });

  it("says what became of a build whose output the activity no longer has", async () => {
    const commit = images.push("branch", "main");
    const argv = ["builds", "start", "shop/app", "--commit", commit, "--request-key", "ticket-12/build"];
    expect((await run(...argv)).code).toBe(0);
    images.deps.db.$client.exec("DELETE FROM actions WHERE type = 'image.build'");
    const again = await textOf(...argv);
    expect(again).toContain("shop/app: build #2");
    expect(again).toContain("succeeded");
  });

  it("says who stopped it when nothing else did, and leaves out what an older panel doesn't say", async () => {
    const gate = holdBuilds(images.images);
    const commit = images.push("branch", "main");
    const following = run("builds", "start", "shop/app", "--commit", commit, "--text");
    await until(
      () => gate.begun.length,
      (begun) => begun > 0,
    );
    await person.must("POST", "/projects/shop/images/app/builds/2/cancel");
    const stopped = await following;
    expect(stopped.code).toBe(1);
    expect(stopped.stderr).toContain("Build #2 of shop/app was cancelled by somebody.");

    const older: typeof fetch = async (input, init) => {
      const answer = await fetch(input, init);
      const build = (await answer.json()) as Partial<ImageBuild>;
      delete build.requestKey;
      return Response.json(build, { status: answer.status });
    };
    const one = await cli.run(["builds", "shop/app", "1", "--text"], { fetch: older });
    expect(one.code, one.stderr).toBe(0);
    expect(one.stdout).not.toContain("Request key");
    expect(one.stdout).not.toContain("undefined");
  });

  it("ends with exit code 1 when no image came of it, the build on standard output", async () => {
    images.images.onBuild = () => ({ exitCode: 1, tail: ["ERROR: missing script: build"] });
    const commit = images.push("branch", "main");
    const failed = await run("builds", "start", "shop/app", "--commit", commit);
    expect(failed.code, failed.stderr).toBe(1);
    expect(jsonOf<ImageBuild>(failed)).toMatchObject({ number: 2, status: "failed" });
    expect(errorOf(failed).code).toBe("image_not_built");
  });

  it("wants one thing to build, and says what it does not know", async () => {
    for (const flags of [[], ["--branch", "main", "--tag", "v1"]]) {
      const refused = await run("builds", "start", "shop/app", ...flags);
      expect([refused.code, errorOf(refused).message]).toEqual([
        2,
        "Say what to build with one of --branch, --tag and --commit.",
      ]);
    }
    const listing = await run("builds", "shop/app", "--fresh");
    expect([listing.code, errorOf(listing).message]).toEqual([
      2,
      "opsifier builds <project>/<image> takes no --fresh.",
    ]);
    expect((await run("builds", "shop/app", "99")).code).toBe(5);
    expect((await run("builds", "shop/app", "last")).code).toBe(2);
  });
});

describe("a deployment that a program asks for", () => {
  /** The image of what somebody has just pushed. */
  const pushed = async () => {
    images.push("branch", "main");
    return images.built({ kind: "branch", name: "main" });
  };

  it("puts exactly one build in place, once, and takes it back", async () => {
    const { number, commit } = await pushed();
    const version = ["--check", "--image", "app", "--build", String(number)];
    const tried = await textOf("deploy", "shop/web", ...version, "--dry-run");
    expect(tried).toContain("It would go ahead now. Nothing was done.");
    expect(await person.activity("service.checked-deploy")).toEqual([]);

    const argv = ["deploy", "shop/web", ...version, "--request-key", "ticket-12/deploy"];
    const deployed = await run(...argv);
    expect(deployed.code, deployed.stderr).toBe(0);
    expect(jsonOf<CheckedDeployDetail>(deployed)).toMatchObject({
      status: "kept",
      made: { image: "app", build: number, commit },
      requestKey: "ticket-12/deploy",
      originDetail: "courier",
    });
    expect((await run(...argv)).code).toBe(0);
    expect(await person.activity("service.checked-deploy")).toHaveLength(1);

    const back = ["rollback", "shop/web", "--with-databases"];
    expect(await textOf(...back, "--dry-run")).toContain("Nothing was done.");
    expect(await person.activity("service.checked-revert")).toEqual([]);
    const undone = await run(...back, "--confirm", "web", "--request-key", "ticket-12/back", "--wait");
    expect(undone.code, undone.stderr).toBe(0);
    expect(await person.activity("service.checked-revert")).toHaveLength(1);
    expect(await textOf("pipeline", "shop")).toMatch(
      /The panel stopped the pipelines of shop.*web was taken back/,
    );
  });

  describe("and takes back", () => {
    const back = ["rollback", "shop/web", "--with-databases", "--confirm", "web", "--request-key"];
    const put = async (requestKey: string) => {
      const { number } = await pushed();
      const version = ["--check", "--image", "app", "--build", String(number)];
      const deployed = await run("deploy", "shop/web", ...version, "--request-key", requestKey);
      expect(deployed.code, deployed.stderr).toBe(0);
    };
    const stateOf = async () =>
      (
        await person.must<CheckedDeploysDocument>("GET", "/projects/shop/services/web/checked-deploys")
      ).items.map(({ requestKey, status }) => [requestKey, status]);

    it("only what it asked to, when it asks again because the answer was lost", async () => {
      await put("one/deploy");
      await put("two/deploy");
      images.context.advance(1000);
      const lost = await cli.run([...back, "two/back", "--wait"], {
        fetch: async (input, init) => {
          const answer = await fetch(input, init);
          if (init?.method === "POST" && !String(init.body).includes("dryRun")) {
            await answer.arrayBuffer();
            throw new TypeError("fetch failed");
          }
          return answer;
        },
      });
      expect(lost.code).toBe(7);

      const [asked] = await person.activity("service.checked-revert");
      const again = await run(...back, "two/back", "--wait");
      expect(again.code, again.stderr).toBe(0);
      expect(jsonOf<ActionEntry>(again)).toMatchObject({ id: asked?.id, status: "succeeded" });
      // Once more when it has long ended, and by somebody who reads.
      expect(await textOf(...back, "two/back")).toContain("this was asked for before, as action");
      expect(await person.activity("service.checked-revert")).toHaveLength(1);
      expect(await stateOf()).toEqual([
        ["two/deploy", "reverted"],
        ["one/deploy", "kept"],
      ]);
    });

    it("nothing with the key of something else, nor without one once it is done", async () => {
      await put("one/deploy");
      const reused = await run(...back, "one/deploy");
      expect([reused.code, errorOf(reused).code]).toEqual([6, "key_reused"]);
      expect((await run(...back, "one/back", "--wait")).code).toBe(0);
      const more = await run("rollback", "shop/web", "--with-databases", "--confirm", "web");
      expect([more.code, errorOf(more).code]).toEqual([6, "checked_deploy_not_revertible"]);
      expect(await person.activity("service.checked-revert")).toHaveLength(1);
    });

    it("nothing while it only tries, whatever there is to take back", async () => {
      const tried = async (...more: string[]) => {
        const answer = await run("rollback", "shop/web", "--with-databases", "--dry-run", ...more);
        expect(answer.code, answer.stderr).toBe(0);
        const { dryRun, wouldRun, reasons } = jsonOf<DryRunAnswer>(answer);
        expect(dryRun).toBe(true);
        return [wouldRun, ...reasons.map(({ code }) => code)];
      };
      expect(await tried()).toEqual([false, "checked_deploy_not_revertible"]);
      await put("one/deploy");
      expect(await tried()).toEqual([true]);
      expect(await tried("--request-key", "one/back")).toEqual([true]);
      expect((await run(...back, "one/back", "--wait")).code).toBe(0);
      expect(await tried("--request-key", "one/back")).toEqual([false, "already_asked"]);
      expect((await tried())[0]).toBe(false);
      expect(await person.activity("service.checked-revert")).toHaveLength(1);
    });
  });

  it("wants an image with its build, a check with both, and no other tag beside them", async () => {
    for (const flags of [
      ["--image", "app"],
      ["--build", "2"],
      ["--image", "app", "--build", "2", "--tag", "v1"],
    ]) {
      const refused = await run("deploy", "shop/web", "--check", ...flags);
      expect([refused.code, errorOf(refused).message]).toEqual([
        2,
        "--image and --build go together, and without --tag.",
      ]);
    }
    for (const flag of ["--dry-run", "--build=2", "--request-key=one"]) {
      const refused = await run("deploy", "shop/web", flag);
      expect(refused.code).toBe(2);
      expect(errorOf(refused).message).toContain("goes with --check.");
    }
    const plain = await run("rollback", "shop/web", "--dry-run");
    expect([plain.code, errorOf(plain).message]).toEqual([2, "opsifier rollback takes no --dry-run."]);
  });
});

describe("opsifier action", () => {
  it("gives the last lines of an output only, when asked to", async () => {
    const { actionId } = await images.build(1);
    const whole = (await textOf("action", actionId as string)).trimEnd().split("\n");
    const last = (await textOf("action", actionId as string, "--lines", "1")).trimEnd().split("\n");
    expect(last.at(-1)).toBe(whole.at(-1));
    expect(last.length).toBeLessThan(whole.length);
    expect((await run("action", actionId as string, "--lines", "none")).code).toBe(2);

    // A panel of an earlier version gives all of it, whatever it is asked.
    const older: typeof fetch = (input, init) => fetch(String(input).replace(/\?lines=.*$/, ""), init);
    const cut = await cli.run(["action", actionId as string, "--lines", "1", "--text"], { fetch: older });
    expect(cut.stdout.trimEnd().split("\n")).toEqual(last);
  });
});
