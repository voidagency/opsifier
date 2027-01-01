import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProjectSummary, Sandbox, SandboxList, ScriptRunDetail } from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as copying from "../../../apps/server/src/features/project-duplicate/copy";
import { untilGone } from "../../../apps/server/src/features/sandboxes/testing";
import { type LivePanel, startLivePanel } from "../../../apps/server/src/testing/live-panel";
import { type CliResult, cliFor, errorOf, jsonOf, type TestedCli } from "./testing";

/** What a program does from a command line, with a key that has a project copied and works in its copies. */

let panel: LivePanel;
let folder: string;
/** With the key of the program. */
let cli: TestedCli;
/** With an ordinary key of an administrator. */
let office: TestedCli;

const run = (...argv: string[]): Promise<CliResult> => cli.run(argv);
const textOf = async (...argv: string[]): Promise<string> => {
  const { code, stdout, stderr } = await run(...argv, "--text");
  expect(code, stderr).toBe(0);
  return stdout;
};
const ask = async (method: string, path: string, body?: unknown) => {
  const { status, body: answer } = await panel.session(
    "GET" === method ? "GET" : method,
    `/api/v1${path}`,
    body,
  );
  expect(status, JSON.stringify(answer)).toBeLessThan(300);
  return answer;
};
const settings = (body: object) => ask("PUT", "/sandboxes/settings", body);
const start = async (...flags: string[]) => {
  const result = await run("sandbox", "start", "shop", "--wait", ...flags);
  expect(result.code, result.stderr).toBe(0);
  return jsonOf<Sandbox>(result);
};

beforeEach(async () => {
  panel = await startLivePanel();
  await ask("POST", "/projects/shop/services/web/storage/mounts", {
    type: "volume",
    name: "files",
    mountPath: "/data",
  });
  await ask("POST", "/projects/shop/services/web/scripts", { name: "hello", script: "echo hello" });
  await panel.deploy("shop", "web");
  await settings({ on: true });
  await ask("PUT", "/sandboxes/models/shop", {});
  const { token } = await panel.createKey({ name: "helper", sandboxModels: ["shop"] });
  const { token: ordinary } = await panel.createKey({ name: "office", level: "write" });
  folder = await mkdtemp(join(tmpdir(), "opsifier-sandboxes-"));
  cli = cliFor({ url: panel.url, key: token }, folder, async () => undefined);
  office = cliFor({ url: panel.url, key: ordinary }, folder, async () => undefined);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await panel.close();
  await rm(folder, { recursive: true, force: true });
});

describe("opsifier sandboxes", () => {
  it("says whether any may be made, what may be copied, and which there are", async () => {
    expect((await run("whoami", "--text")).stdout).toContain("helper, sandboxes of shop");
    const empty = await textOf("sandboxes");
    expect(empty).toContain("3 at once at most (0 now), for 4 h unless said otherwise and 24 h at most");
    expect(empty).toContain("What may be copied: shop");
    expect(empty).toContain("There is none now.");

    await start("--hours", "2");
    expect(await textOf("sandboxes")).toMatch(/^shop-sandbox-1 +shop +ready +helper +\d{4}-/m);
    expect(jsonOf<SandboxList>(await run("sandboxes"))).toMatchObject({
      held: 1,
      models: [{ project: "shop" }],
    });

    await ask("PUT", "/projects/shop/pipeline/services/web", { environment: "production" });
    await settings({ on: false });
    const closed = await textOf("sandboxes");
    expect(closed).toContain("Sandboxes are off on this panel.");
    expect(closed).toContain("What may be copied: shop (something in it is in production)");
    const french = await cli.run(["sandboxes", "--text"], {
      env: {
        LANG: "fr_FR.UTF-8",
        OPSIFIER_URL: panel.url,
        OPSIFIER_API_KEY: (await panel.createKey({})).token,
      },
    });
    expect(french.stdout).toContain("Les bacs à sable sont coupés sur ce panneau.");
  });
});

describe("opsifier sandbox", () => {
  it("has one made and waits until it is ready, for as long as asked", async () => {
    const made = await start("--hours", "2");
    expect(made).toMatchObject({ project: "shop-sandbox-1", model: "shop", state: "ready" });
    expect(Date.parse(made.expiresAt) - Date.parse(made.createdAt)).toBe(2 * 3_600_000);

    // By the project it is, as every other command calls it, or by its id.
    for (const named of [made.project, made.id]) {
      const text = await textOf("sandbox", named);
      expect(text).toContain("Copy of");
      expect(text).toMatch(/^web +app +running$/m);
      expect(text).toContain("opsifier services shop-sandbox-1");
    }
    expect((await run("sandbox", "shop-sandbox-9")).code).toBe(5);
  });

  it("returns at once without --wait, and makes nothing twice under one key of the request", async () => {
    const asked = await textOf("sandbox", "start", "shop", "--request-key", "ticket-12");
    expect(asked).toContain("shop-sandbox-1: copy of shop under way.");
    expect(asked).toContain("opsifier sandbox shop-sandbox-1");
    const again = await start("--request-key", "ticket-12");
    expect(again.project).toBe("shop-sandbox-1");
    expect(jsonOf<SandboxList>(await run("sandboxes")).sandboxes).toHaveLength(1);
    // Asked for once more, it is told as it stands and not as something that begins.
    expect(await textOf("sandbox", "start", "shop", "--request-key", "ticket-12")).toMatch(/^State +ready$/m);
  });

  it("works in it with the commands every project has, and in nothing else", async () => {
    const { project } = await start();
    const web = `${project}/web`;
    await writeFile(join(folder, "change.tar.gz"), "an archive");

    expect(await textOf("services", project)).toMatch(/^shop-sandbox-1 +web +app +running/m);
    expect((await run("logs", web)).code).toBe(0);
    expect(jsonOf<ScriptRunDetail>(await run("run", web, "hello")).status).toBe("succeeded");
    expect((await run("restart", web, "--wait")).code).toBe(0);
    const sent = await run(
      "import",
      "files",
      web,
      "change.tar.gz",
      "--no-safety-backup",
      "--confirm",
      "files",
    );
    expect(sent.code, sent.stderr).toBe(0);
    expect((await run("tests", "pages", web, "--path", "/", "--detach")).code).toBe(0);

    for (const argv of [
      ["services", "shop"],
      ["logs", "shop/web"],
      ["run", "shop/web", "hello"],
    ]) {
      expect([argv, (await run(...argv)).code]).toEqual([argv, 5]);
    }
    for (const argv of [
      ["projects"],
      ["deploy", web],
      ["scripts", "add", web, "more", "--command", "id"],
      ["expiry", "clear", project],
      ["duplicate", project, "mine"],
    ]) {
      const refused = await run(...argv);
      expect([argv, refused.code, errorOf(refused).code]).toEqual([argv, 4, "sandbox_key"]);
    }
  });

  it("removes one only once told to, and waits until nothing is left", async () => {
    const { id, project } = await start();
    const asked = await run("sandbox", "end", project);
    expect([asked.code, errorOf(asked).code]).toEqual([2, "confirmation_required"]);
    expect(errorOf(asked).message).toContain("nothing of it can be brought back");
    expect(jsonOf<Sandbox>(await run("sandbox", project)).state).toBe("ready");

    const [ended] = await Promise.all([
      run("sandbox", "end", project, "--yes", "--wait", "--text"),
      untilGone(panel.context, id),
    ]);
    expect(ended.code, ended.stderr).toBe(0);
    expect(ended.stdout).toContain(`Nothing is left of ${project}.`);
    expect(await textOf("sandbox", id)).toMatch(/^State +gone$/m);
  });

  it("ends with a failure when it could not be made, and says why", async () => {
    vi.spyOn(copying, "copyVolume").mockRejectedValue(new Error("no room left"));
    const failed = await run("sandbox", "start", "shop", "--wait");
    expect([failed.code, errorOf(failed).code]).toEqual([1, "sandbox_not_made"]);
    expect(errorOf(failed).message).toContain("shop-sandbox-1 could not be made: ");
    expect(jsonOf<Sandbox>(failed)).toMatchObject({ project: "shop-sandbox-1", state: "failed" });
  });

  it("passes the panel's refusals on, in its words", async () => {
    await settings({ limit: 1 });
    await start();
    const full = await run("sandbox", "start", "shop");
    expect([full.code, errorOf(full).code]).toEqual([6, "sandbox_limit"]);
    const unknown = await run("sandbox", "start", "secret");
    expect([unknown.code, errorOf(unknown).code]).toEqual([5, "sandbox_model_unknown"]);
    expect((await run("sandbox", "start", "shop", "--hours", "half")).code).toBe(2);
    expect((await run("sandbox", "start", "shop", "--hours", "25")).code).toBe(2);
    expect((await run("sandbox", "end", "shop-sandbox-1", "--hours", "2")).code).toBe(2);
    expect((await run("sandbox")).code).toBe(2);
  });
});

describe("a closed network", () => {
  const closedOf = async (project: string) =>
    ((await ask("GET", `/projects/${project}`)) as ProjectSummary).closedNetwork === true;
  const made = async (...argv: string[]) => {
    const { code, stderr } = await office.run(argv);
    expect(code, stderr).toBe(0);
  };

  it("is chosen with the project, and is its original's for a copy that says nothing", async () => {
    await made("create", "lab", "--closed-network");
    expect(await closedOf("lab")).toBe(true);
    await made("create", "site/web", "--image", "nginx:1.27", "--closed-network");
    expect(await closedOf("site")).toBe(true);
    await made("duplicate", "site", "site-too", "--no-data", "--wait");
    expect(await closedOf("site-too")).toBe(true);
    await made("duplicate", "site", "site-open", "--no-data", "--open-network", "--wait");
    expect(await closedOf("site-open")).toBe(false);
    await made("duplicate", "secret", "secret-closed", "--no-data", "--closed-network", "--wait");
    expect(await closedOf("secret-closed")).toBe(true);
  });

  it("is refused to a project there is already, and both ways at once", async () => {
    const late = await office.run(["create", "secret/more", "--image", "nginx:1.27", "--closed-network"]);
    expect([late.code, errorOf(late).message]).toEqual([
      2,
      expect.stringContaining("the network of a project is closed when it is made"),
    ]);
    const both = await office.run(["duplicate", "shop", "other", "--closed-network", "--open-network"]);
    expect([both.code, errorOf(both).message]).toEqual([2, expect.stringContaining("say opposite things")]);
    expect(await closedOf("secret")).toBe(false);
  });
});
