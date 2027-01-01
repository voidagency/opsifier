import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProjectList, SeriesDetail, SeriesList } from "@opsifier/contract";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sweepNow } from "../../../apps/server/src/features/project-expiry/service";
import { insertProject } from "../../../apps/server/src/features/projects/repo";
import { eventually } from "../../../apps/server/src/features/sandboxes/testing";
import { rowsOf } from "../../../apps/server/src/features/series/repo";
import { timing as polling } from "../../../apps/server/src/features/series/work";
import { type LivePanel, startLivePanel } from "../../../apps/server/src/testing/live-panel";
import { type CliResult, cliFor, errorOf, jsonOf, type TestedCli } from "./testing";

/** The same checks on several projects, from a file of this machine to a table. */

let panel: LivePanel;
let folder: string;
let cli: TestedCli;

const RECIPE = `name: Contact form
ticket: 71234
projects:
  - shop
  - project: blog
    values: { said: not ok }
values:
  said: ok
checks:
  - name: Up
    in: web
    script: echo ok - answers
  - name: Form
    in: web
    script: |
      echo ok - has a label
      echo "$said - sends its message"
`;

const run = (...argv: string[]): Promise<CliResult> => cli.run(argv);
const french = (...argv: string[]): Promise<CliResult> =>
  cli.run(argv, { env: { ...env, LANG: "fr_FR.UTF-8" } });
let env: Record<string, string>;

const file = (name: string, text: string) => writeFile(join(folder, name), text);

async function ask<T>(method: string, path: string, body?: unknown): Promise<T> {
  const answer = await panel.session<T>(method, `/api/v1${path}`, body);
  expect(answer.status, JSON.stringify(answer.body)).toBeLessThan(300);
  return answer.body;
}

const projects = async () =>
  (await ask<ProjectList>("GET", "/projects")).projects.map(({ name }) => name).sort();

async function begun(...argv: string[]): Promise<SeriesDetail> {
  const result = await run("series", "run", "recipe.yml", ...argv);
  expect(result.code, result.stderr).toBe(0);
  return jsonOf<SeriesDetail>(result);
}

beforeEach(async () => {
  vi.spyOn(polling, "pollMs", "get").mockReturnValue(1);
  panel = await startLivePanel();
  // Docker is simulated here, and has no shell to give the value of a recipe to.
  panel.context.docker.execHandler = ({ command }) => {
    const said = /^export said='(.+)'$/m.exec(command.at(-1) ?? "")?.[1];
    return said !== undefined && command.at(-1)?.includes("$said")
      ? { output: `ok - has a label\n${said} - sends its message\n`, exitCode: 0 }
      : undefined;
  };
  await panel.deploy("shop", "web");
  await ask("POST", "/projects", { name: "blog" });
  await ask("POST", "/projects/blog/services", { name: "web" });
  await ask("PUT", "/projects/blog/services/web/source", { image: "traefik/whoami:v1.10" });
  await panel.deploy("blog", "web");
  const { token } = await panel.createKey({ name: "office", level: "write" });
  folder = await mkdtemp(join(tmpdir(), "opsifier-series-"));
  env = { OPSIFIER_URL: panel.url, OPSIFIER_API_KEY: token };
  cli = cliFor({ url: panel.url, key: token }, folder, async () => undefined);
  await file("recipe.yml", RECIPE);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await panel.close();
  await rm(folder, { recursive: true, force: true });
});

describe("opsifier series run", () => {
  it("runs the checks on a copy of each project and gives one table, with what does not hold below", async () => {
    const before = await projects();
    const watched = await run("series", "run", "recipe.yml", "--wait", "--text");
    expect(watched.code).toBe(1);
    expect(watched.stdout).toContain("Contact form is under way.");
    // Once, as soon as it is known, and whatever becomes of its copy.
    expect(watched.stdout.match(/^shop: passes.*$/gm)).toEqual(["shop: passes (Up 1/1, Form 2/2)"]);
    expect(watched.stdout).toMatch(/^PROJECT +RESULT +Up +Form$/m);
    expect(watched.stdout).toMatch(/^shop +passes +1\/1 +2\/2$/m);
    expect(watched.stdout).toMatch(/^blog +fails +1\/1 +1\/2$/m);
    expect(watched.stdout).toMatch(/^Ticket +71234$/m);
    expect(watched.stdout).toContain("2 projects: 1 fails, 1 passes.");
    expect(watched.stdout).toMatch(/^ {2}blog · Form · sends its message$/m);
    expect(watched.stderr).toContain("Contact form did not pass. 2 projects: 1 fails, 1 passes.");
    expect(await projects()).toEqual(before);
  });

  it("says which copies are kept, and only those that the recipe keeps", async () => {
    await file("recipe.yml", `${RECIPE}keepFailed: true\n`);
    const { stdout } = await run("series", "run", "recipe.yml", "--wait", "--text");
    expect(stdout.match(/^.*its copy stays.*$/gm)).toEqual(["blog: its copy stays for a day: blog-try-1"]);
  });

  it("doesn't say of a copy that could not go yet that it stays", async () => {
    await run("series", "run", "recipe.yml", "--wait");
    const [one] = jsonOf<SeriesList>(await run("series")).series;
    const { db } = panel.context.deps;
    const { copyName, copySince } = rowsOf(db, one?.id ?? "")[1] ?? {};
    // As if something had been in the way of its removal.
    insertProject(db, copyName ?? "", copySince ?? new Date());

    const detail = jsonOf<SeriesDetail>(await run("series", "Contact form"));
    expect(detail.rows[1]).toMatchObject({ state: "failed", doing: null, copy: "blog-try-1" });
    expect((await run("series", "Contact form", "--text")).stdout).not.toContain("its copy stays");
  });

  it("says each thing that the panel refuses at one place, on a line of its own", async () => {
    const wrong = RECIPE.replace("said: not ok", "site: front").replace(
      "    in: web\n",
      '    in: "{{site}}"\n',
    );
    await file("recipe.yml", wrong);
    const refused = await run("series", "run", "recipe.yml", "--text");
    expect(refused.code).toBe(2);
    expect(refused.stderr).toContain(
      "checks.0.in: There is no value for site in shop\n    There is no service front in blog\n",
    );
  });

  it("gives a script the whole answer, and ends with code 0 only when everything passed", async () => {
    const failed = await run("series", "run", "recipe.yml", "--wait");
    expect(failed.code).toBe(1);
    expect(errorOf(failed).code).toBe("series_not_passed");
    expect(jsonOf<SeriesDetail>(failed)).toMatchObject({ state: "failed", counts: { failed: 1, passed: 1 } });

    const passed = await run("series", "run", "recipe.yml", "--only", "shop", "--wait");
    expect(passed.code, passed.stderr).toBe(0);
    expect(jsonOf<SeriesDetail>(passed).rows.map(({ project, state }) => [project, state])).toEqual([
      ["shop", "passed"],
    ]);
  });

  it("returns at once without --wait, and says where to look", async () => {
    const asked = await run("series", "run", "recipe.yml", "--text");
    expect(asked.code, asked.stderr).toBe(0);
    expect(asked.stdout).toContain("Contact form is under way on 2 project(s).");
    const [one] = jsonOf<SeriesList>(await run("series")).series;
    expect(asked.stdout).toContain(`opsifier series ${one?.id}`);
    expect(asked.stdout).toContain(`opsifier series stop ${one?.id}`);
  });

  it("prints the table alone as Markdown or as CSV, in the language of the environment", async () => {
    const markdown = await run("series", "run", "recipe.yml", "--wait", "--markdown", "--text");
    expect(markdown.code).toBe(1);
    expect(markdown.stdout).toMatch(
      /^\*\*Contact form\*\* · ticket 71234 · checked on copies · .+ UTC\n\n\| Project /,
    );
    expect(markdown.stdout).toContain("| shop | passes | 1/1 | 2/2 |\n| blog | fails | 1/1 | 1/2 |\n");

    const csv = await french("series", "Contact form", "--csv");
    expect(csv.code, csv.stderr).toBe(0);
    expect(csv.stdout.split("\n")[0]?.trim()).toBe("project,result,check,point,before,after,effect,why");
    expect(csv.stdout).toContain('"blog","failed","Form","sends its message","failed"');

    const both = await run("series", "Contact form", "--markdown", "--csv");
    expect(both.code).toBe(2);
    expect(errorOf(both).message).toContain("keep one");
  });

  it("says on which line a recipe is wrong, before anything is asked of the panel", async () => {
    await file(
      "wrong.yml",
      RECIPE.replace("    in: web\n    script: echo", "    script: echo").replace("ticket", "tickets"),
    );
    const refused = await run("series", "run", "wrong.yml", "--text");
    expect(refused.code).toBe(2);
    expect(refused.stderr).toContain("wrong.yml can't be followed as it is.");
    expect(refused.stderr).toContain("line 2, tickets: Nothing in a recipe has this name");
    expect(refused.stderr).toContain("line 10, checks.0.in: Required");
    expect(jsonOf<SeriesList>(await run("series")).series).toEqual([]);

    const inFrench = await french("series", "run", "wrong.yml", "--text");
    expect(inFrench.stderr).toContain("wrong.yml ne peut pas être suivi tel quel.");
    expect(inFrench.stderr).toContain("ligne 10, checks.0.in: À remplir");
    await file("torn.yml", "name: a\nprojects: [{{shop}}]");
    const torn = await run("series", "run", "torn.yml", "--text");
    expect(torn.stderr).toContain("line 2: Put quotes around {{shop}}");
    expect((await run("series", "run", "nowhere.yml")).code).toBe(2);
  });

  it("says on which line of the file the panel refuses something, only a part of it asked for or not", async () => {
    await file("lost.yml", RECIPE.replace("  - project: blog", "  - project: blog\n  - project: lost"));
    for (const only of [[], ["--only", "lost,shop"]]) {
      const refused = await run("series", "run", "lost.yml", "--text", ...only);
      expect(refused.code).toBe(2);
      expect(refused.stderr).toMatch(/line 6, projects\.2/);
    }
    const unknown = await run("series", "run", "recipe.yml", "--only", "shop,moon");
    expect(unknown.code).toBe(2);
    expect(errorOf(unknown).message).toBe("moon is not in this recipe.");
  });
});

describe("opsifier series", () => {
  it("lists them, reads one by its name or its id, and gives its recipe back", async () => {
    expect((await run("series", "--text")).stdout).toContain("opsifier series run recipe.yml");
    const { id } = await begun("--wait", "--only", "shop");
    expect((await run("series", "--text")).stdout).toMatch(
      new RegExp(`Contact form +passed +1 project: 1 passes\\. +${id}$`, "m"),
    );
    for (const named of [id, "Contact form"]) {
      expect(jsonOf<SeriesDetail>(await run("series", named)).id).toBe(id);
    }
    expect((await run("series", "nothing")).code).toBe(5);

    const { stdout } = await run("series", "recipe", id);
    expect(stdout).toContain("name: Contact form\nticket:");
    await file("again.yml", stdout);
    const again = await run("series", "run", "again.yml", "--wait");
    expect(again.code, again.stderr).toBe(0);
    expect(jsonOf<SeriesDetail>(again).recipe).toEqual(jsonOf<SeriesDetail>(await run("series", id)).recipe);
  });

  it("stops one, goes on with what is left, and forgets it only when told twice", async () => {
    await file("recipe.yml", RECIPE.replace("echo ok - answers", "sleep 60"));
    const { id } = await begun("--only", "shop");
    expect((await run("series", "stop", id, "--text")).stdout).toContain("is being stopped");
    await vi.waitFor(
      async () => expect(jsonOf<SeriesDetail>(await run("series", id)).state).toBe("stopped"),
      { timeout: 10_000, interval: 50 },
    );
    const { stdout } = await run("series", id, "--text");
    expect(stdout).toContain(`opsifier series resume ${id}`);
    // The copy it was at is still there, and on its way out.
    expect(jsonOf<SeriesDetail>(await run("series", id)).rows).toMatchObject([{ copy: "shop-try-1" }]);
    expect(stdout).not.toContain("its copy stays");

    const resumed = await run("series", "resume", id);
    expect(resumed.code, resumed.stderr).toBe(0);
    expect((await run("series", "delete", id, "--yes")).code).toBe(6);
    await run("series", "stop", id);
    await vi.waitFor(
      async () => expect(jsonOf<SeriesDetail>(await run("series", id)).state).toBe("stopped"),
      { timeout: 10_000, interval: 50 },
    );

    const asked = await run("series", "delete", id);
    expect(asked.code).toBe(2);
    expect(errorOf(asked).code).toBe("confirmation_required");
    expect((await run("series", "delete", id, "--yes", "--text")).stdout).toContain("is forgotten");
    expect((await run("series", id)).code).toBe(5);
    // The panel removes what is past its date each minute, and nobody waited for these copies.
    await eventually(
      async () => {
        await sweepNow(panel.context.deps);
        return projects();
      },
      (names) => !names.some((name) => name.startsWith("shop-try")),
    );
  }, 30_000);

  it("is refused to a key that reads only, and to one of some projects", async () => {
    for (const key of [{ level: "read" as const }, { level: "write" as const, projects: ["shop"] }]) {
      const { token } = await panel.createKey({ name: "small", ...key });
      const small = cliFor({ url: panel.url, key: token }, folder, async () => undefined);
      expect((await small.run(["series", "run", "recipe.yml"])).code).toBe(4);
    }
  });
});
