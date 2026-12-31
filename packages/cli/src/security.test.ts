import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ProjectVulnerabilities,
  ProjectWatch,
  SecurityOverview,
  ServiceVulnerabilities,
  WatchDiff,
  WatchException,
  WatchExceptionList,
  WatchedService,
  WatchHistory,
} from "@opsifier/contract";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_PASSWORD } from "../../../apps/server/src/testing/harness";
import { type LivePanel, startLivePanel } from "../../../apps/server/src/testing/live-panel";
import { warnUnread } from "./security";
import type { CommandContext } from "./shared";
import { cliFor, errorOf, jsonOf, type TestedCli } from "./testing";

let panel: LivePanel;
let folder: string;
let cli: TestedCli;

beforeAll(async () => {
  panel = await startLivePanel();
  const { token: key } = await panel.createKey({ name: "watch", level: "write" });
  folder = await mkdtemp(join(tmpdir(), "opsifier-watch-"));
  cli = cliFor({ url: panel.url, key }, folder, async () => undefined);
  await panel.deploy("shop", "web");
});

afterAll(async () => {
  await panel.close();
  await rm(folder, { recursive: true, force: true });
});

/** A day as the panel takes it, some days from the panel's own today. */
const dayIn = (days: number) =>
  new Date(panel.context.deps.now() + days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

describe("the watch over a service, from the command line", () => {
  it("says there is nothing yet before the first scan", async () => {
    const result = await cli.run(["scan", "history", "shop/web", "--text"]);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("opsifier scan run shop/web");
    expect(jsonOf<WatchDiff>(await cli.run(["scan", "diff", "shop/web"])).to).toBeNull();
  });

  it("keeps each scan, and finds nothing new the second time", async () => {
    expect((await cli.run(["scan", "run", "shop/web"])).code).toBe(0);
    expect((await cli.run(["scan", "run", "shop/web"])).code).toBe(0);

    const history = jsonOf<WatchHistory>(await cli.run(["scan", "history", "shop/web"]));
    expect(history.items).toHaveLength(2);
    const [second, first] = history.items;
    expect(first).toMatchObject({ source: "image", new: first?.total, fixed: 0 });
    expect(second).toMatchObject({ new: 0, fixed: 0, unchanged: first?.total });
    expect(second?.fingerprint).toBe(first?.fingerprint);

    const diff = await cli.run(["scan", "diff", "shop/web", "--text"]);
    expect(diff.code).toBe(0);
    expect(diff.stdout).toContain("Nothing changed since the result before.");
    const document = jsonOf<WatchDiff>(await cli.run(["scan", "diff", "shop/web"]));
    expect(document).toMatchObject({ new: [], fixed: [] });
    expect(document.unchanged).toBe(first?.total);

    const table = (await cli.run(["scan", "history", "shop/web", "--text"])).stdout;
    expect(table).toContain(second?.id);
    expect((await cli.run(["scan", "history", "shop/web", "--source", "everything"])).code).toBe(2);
  });

  it("compares the first result with nothing: everything in it is new", async () => {
    const history = jsonOf<WatchHistory>(await cli.run(["scan", "history", "shop/web"]));
    const first = history.items.at(-1);

    const result = await cli.run(["scan", "diff", "shop/web", "--to", first?.id ?? "", "--text"]);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Everything it found counts as new.");
  });

  it("leaves a vulnerability out until a day, with a reason, and lists it", async () => {
    const scan = jsonOf<ServiceVulnerabilities>(await cli.run(["scan", "shop/web"]));
    const advisory = scan.latest?.findings[0]?.id ?? "";

    expect((await cli.run(["scan", "accept", "shop/web", advisory, "--until", dayIn(30)])).code).toBe(2);
    const refused = await cli.run([
      "scan",
      "accept",
      "shop/web",
      advisory,
      "--reason",
      "x",
      "--until",
      dayIn(400),
    ]);
    expect(refused.code).toBe(2);
    expect(refused.stderr).toContain("365 days");

    const accepted = await cli.run([
      "scan",
      "accept",
      "shop/web",
      advisory,
      "--reason",
      "Behind the proxy, never reached",
      "--until",
      dayIn(30),
      "--text",
    ]);
    expect(accepted.code).toBe(0);
    expect(accepted.stdout).toContain(dayIn(30));
    expect(accepted.stdout).toContain(advisory);

    const listed = jsonOf<WatchExceptionList>(await cli.run(["scan", "exceptions", "shop/web"]));
    expect(listed.items).toEqual([
      expect.objectContaining({
        advisory,
        kind: "accepted_risk",
        active: true,
        endsAt: `${dayIn(30)}T23:59:59.999Z`,
      }),
    ]);
    expect(jsonOf<ProjectWatch>(await cli.run(["security", "survey", "shop", "--detach"]))).toBeDefined();
  });

  it("ends an exception early on request", async () => {
    const [exception] = jsonOf<WatchExceptionList>(await cli.run(["scan", "exceptions", "shop/web"])).items;

    const ended = await cli.run(["scan", "exceptions", "end", "shop/web", exception?.id ?? ""]);

    expect(ended.code).toBe(0);
    expect(jsonOf<WatchException>(ended)).toMatchObject({ id: exception?.id, active: false });
    expect(jsonOf<WatchExceptionList>(await cli.run(["security", "exceptions"])).items).toEqual([]);
    const all = jsonOf<WatchExceptionList>(await cli.run(["security", "exceptions", "--all"]));
    expect(all.items.map((item) => item.id)).toEqual([exception?.id]);
    expect((await cli.run(["scan", "exceptions", "end", "shop/web", "nothing-like-it"])).code).toBe(5);
  });
});

describe("the watch over every project, from the command line", () => {
  it("surveys a project now and waits for its end", async () => {
    const result = await cli.run(["security", "survey", "shop", "--text"]);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("shop: the survey is done");
    expect(jsonOf<ProjectWatch>(await cli.run(["security", "survey", "shop"]))).toMatchObject({
      projectName: "shop",
      lastSurvey: { status: "done", trigger: "manual" },
    });
  });

  it("lists what a project has, and says which of its services nobody read", async () => {
    const document = jsonOf<ProjectVulnerabilities>(await cli.run(["security", "list", "shop"]));
    expect(document.findings.length).toBeGreaterThan(0);
    expect(document.services.map(({ serviceName, node }) => [serviceName, node])).toContainEqual([
      "web",
      null,
    ]);

    const severe = jsonOf<ProjectVulnerabilities>(
      await cli.run(["security", "list", "shop", "--severity", "critical"]),
    );
    expect(severe.findings.every(({ severity }) => severity === "critical")).toBe(true);
    expect(severe.findings.length).toBeLessThan(document.findings.length);

    const text = await cli.run(["security", "list", "shop", "--text", "--limit", "1"]);
    expect(text.stdout).toContain(`Known vulnerabilities of shop: ${document.findings.length}`);
    expect(text.stdout).toContain(document.findings[0]?.advisory);
    expect(text.stdout).toContain(`${document.findings.length - 1} more`);

    expect((await cli.run(["security", "list", "shop", "--severity", "awful"])).code).toBe(2);
    expect((await cli.run(["security", "list"])).code).toBe(2);
    expect((await cli.run(["security", "list", "nowhere"])).code).toBe(5);
  });

  it("tells a service nobody read from one whose server did not answer", () => {
    const service = (serviceName: string, state: WatchedService["state"], node: string | null = null) =>
      ({ serviceName, state, node }) as WatchedService;
    const said: [string, unknown][] = [];
    const warn = (...services: WatchedService[]) => {
      const t: CommandContext["t"] = (key, vars) => String(said.push([key, vars]));
      warnUnread({ t, warn: () => {} }, services);
      return said.splice(0);
    };
    expect(warn(service("web", "read"), service("db", "left_out"))).toEqual([]);
    expect(
      warn(service("web", "never"), service("far", "unknown", "front"), service("api", "never", "front")),
    ).toEqual([
      ["security.unread", { services: "web, api (front)" }],
      ["security.unheard", { services: "far (front)" }],
    ]);
  });

  it("shows every project, and which were never surveyed", async () => {
    const overview = jsonOf<SecurityOverview>(await cli.run(["security"]));

    expect(overview.settings).toMatchObject({ enabled: true, windowStart: 1, windowEnd: 5 });
    expect(overview.projects.map((project) => [project.projectName, project.surveyedAt !== null])).toEqual([
      ["secret", false],
      ["shop", true],
    ]);

    const text = (await cli.run(["security", "--text"])).stdout;
    expect(text).toContain("Every night between 01:00 and 05:00 UTC");
    expect(text).toContain("Never surveyed: secret.");
    expect(text).toContain("SERVICES READ");
  });
});

describe("tracked dependency inventory", () => {
  it("keeps key-based reads but uses a personal session to link and revoke a branch", async () => {
    const key = (await panel.createKey({ level: "write", name: "tracking" })).token;
    const both = cliFor({ url: panel.url, key }, await mkdtemp(join(folder, "tracking-")), (code) =>
      panel.session("POST", "/api/v1/auth/cli/requests/" + code + "/approve", {
        currentPassword: TEST_PASSWORD,
      }),
    );
    const file = join(folder, "branch.json");
    await writeFile(
      file,
      JSON.stringify({
        provider: "github",
        repository: "example/shop",
        branch: "main",
        role: "staging",
        roots: [{ directory: ".", manager: "npm" }],
        expiresAt: new Date(panel.context.deps.now() + 86400000).toISOString(),
      }),
    );
    const link = () => both.run(["inventory", "add", "shop", file, "--json"]);
    const list = async () => jsonOf(await both.run(["inventory", "list", "shop", "--json"]));
    expect(await list()).toEqual({ items: [] });
    expect(errorOf(await link()).code).toBe("session_required");
    expect((await both.signIn()).code).toBe(0);
    const result = await link();
    expect(result.code).toBe(0);
    const { id } = jsonOf<{ id: string }>(result);
    const remove = ["inventory", "remove", "shop", id, "--json"];
    expect((await both.run(remove)).code).not.toBe(0);
    expect(await list()).toMatchObject({ items: [{ id }] });
    expect(errorOf(await cli.run([...remove, "--yes"])).code).toBe("session_required");
    expect((await both.run([...remove, "--yes"])).code).toBe(0);
    expect(await list()).toEqual({ items: [] });
  });

  it("accepts a Composer range and prints JSON and human output", async () => {
    expect(jsonOf(await cli.run(["inventory", "find", "drupal/core", "<10.6.24", "--json"]))).toEqual({
      items: [],
    });
    expect((await cli.run(["inventory", "list", "shop", "--text"])).stdout).toContain("No matching");
    expect((await cli.run(["inventory", "remove", "shop", "missing"])).code).not.toBe(0);
  });
});
