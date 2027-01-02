import { writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import type {
  ActionEntry,
  ServiceTests,
  SiteTestSettings,
  StartTestRunRequest,
  TestRunDetail,
} from "@opsifier/contract";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FakeTools } from "../../../apps/server/src/core/tools";
import { type LivePanel, startLivePanel } from "../../../apps/server/src/testing/live-panel";
import { type CliResult, cliFor, errorOf, jsonOf, type TestedCli } from "./testing";

let panel: LivePanel;
let folder: string;
let key: string;
let cli: TestedCli;

const WEB = "/api/v1/projects/shop/services/web/tests";
const BOX = "/api/v1/projects/lab/services/site/tests";

beforeAll(async () => {
  panel = await startLivePanel();
  ({ token: key } = await panel.createKey({ name: "tests", level: "write" }));
  folder = await mkdtemp(join(tmpdir(), "opsifier-tests-"));
  cli = cliFor({ url: panel.url, key }, folder, async () => undefined);
});

afterAll(async () => {
  await panel.close();
  await rm(folder, { recursive: true, force: true });
});

const tests = (...argv: string[]): Promise<CliResult> => cli.run(["tests", ...argv]);
const textOf = async (...argv: string[]): Promise<string> => (await tests(...argv, "--text")).stdout;
const documentOf = async (path = WEB) => (await panel.session<ServiceTests>("GET", path)).body;

/** What the command asks the panel to run, or sends it, seen on its way there. */
async function asked(
  ...argv: string[]
): Promise<{ result: CliResult; run: StartTestRunRequest | undefined }> {
  let run: StartTestRunRequest | undefined;
  const result = await cli.run(["tests", ...argv], {
    env: { OPSIFIER_URL: panel.url, OPSIFIER_API_KEY: key, CUSTOMER_PASSWORD: "from here" },
    fetch: (input, init) => {
      if (init?.method === "POST" && String(input).endsWith("/runs")) {
        run = JSON.parse(init.body as string) as StartTestRunRequest;
      }
      return fetch(input, init);
    },
  });
  return { result, run };
}

/** Has the container of this command leave these files and fail, as the one of a run cut short does. */
async function testsLeaving(files: Record<string, object>, ...args: string[]): Promise<CliResult> {
  const tools = panel.context.deps.tools as FakeTools;
  tools.handler = ({ args: given }) => {
    const output = /"source=([^"]*)","target=\/output"/.exec(given.join(" "))?.[1];
    if (output === undefined) {
      return undefined;
    }
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(output, name), JSON.stringify(content));
    }
    return { exitCode: 1, tail: [] };
  };
  try {
    return await tests(...args, "--text");
  } finally {
    tools.handler = undefined;
  }
}

describe("checking the pages of a site", () => {
  it("says what a service needs before its pages can be opened", async () => {
    expect(await textOf("shop/web")).toContain("opsifier deploy shop/web");
    const early = await tests("pages", "shop/web");
    expect(early.code).toBe(6);
    expect(errorOf(early).code).toBe("service_not_deployed");

    await panel.deploy("shop", "web");
    expect(await textOf("shop/web")).toContain("opsifier tests pages shop/web");
    expect(await textOf("history", "shop/web")).toContain("opsifier tests pages shop/web");
  });

  it("waits for the pages to be opened, and gives what was found", async () => {
    const result = await tests("pages", "shop/web");

    expect(result.code).toBe(0);
    expect(jsonOf(result)).toEqual((await documentOf()).latest);
    expect(jsonOf(await tests("shop/web"))).toEqual(await documentOf());
  });

  it("fails when a page does, with the same results on its standard output", async () => {
    const result = await tests("pages", "shop/web", "--path", "/,/missing");

    expect(result.code).toBe(1);
    expect(errorOf(result)).toMatchObject({
      code: "tests_failed",
      message: "Some pages of shop/web have errors: 1 of 2.",
    });
    const run = jsonOf<TestRunDetail>(result);
    expect(run).toMatchObject({ kind: "pages", status: "failed" });
    expect(run).toEqual((await documentOf()).latest);
    // Looking at it again is not running it again.
    expect((await tests("shop/web")).code).toBe(0);
  });

  it("lists the pages with errors first, and says once what both screens show", async () => {
    const lines = (await textOf("shop/web")).split("\n");
    const rows = lines.filter((line) => /^(failed|warning|passed) /.test(line));

    expect(lines[1]).toBe("Pages with errors: 1 of 2. Warnings: 1.");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatch(/^failed +\/missing +The page answers with error 404$/);
    expect(rows[1]).toMatch(/^warning +\/ +Wider than the screen by 24 pixels · on a phone only$/);
    expect(lines).toContain("Linked from the first page, and not checked: /about, /contact, /blog");
  });

  it("takes several pages at once, and leaves a comma inside a path alone", async () => {
    const { run } = await asked("pages", "shop/web", "--path", "/contact,/node/1,2", "--path", "/about");

    expect(run).toEqual({ kind: "pages", paths: ["/contact", "/node/1,2", "/about"] });
  });

  it("can be started without waiting for it", async () => {
    const result = await tests("pages", "shop/web", "--detach");

    expect(result.code).toBe(0);
    const action = jsonOf<ActionEntry>(result);
    expect(action).toMatchObject({ type: "service.pages-check" });
    await vi.waitFor(async () => {
      expect(jsonOf<ActionEntry>(await cli.run(["action", action.id]))).toMatchObject({
        status: "succeeded",
      });
    });
    expect(jsonOf<TestRunDetail>(await tests("shop/web", "--run", action.id)).id).toBe(action.id);
  });

  it("says what cut a check short, and not that pages have errors", async () => {
    const pages = [{ path: "/", device: "desktop", problems: [] }];
    const result = await testsLeaving(
      { "results.json": { pages, problem: "Out of luck." } },
      "pages",
      "shop/web",
    );

    expect(result.code).toBe(1);
    expect(result.stdout).toContain("What stopped the check before its end:\n  Out of luck.");
    expect(result.stderr).toContain("The check of the pages of shop/web stopped before its end.");
  });

  it("fails as any work does when the pages could not be opened at all", async () => {
    const tools = panel.context.deps.tools as FakeTools;
    tools.handler = ({ args }) =>
      args.includes("--entrypoint=node") ? { exitCode: 125, tail: ["no such network"] } : undefined;
    try {
      const result = await tests("pages", "shop/web");

      expect(result.code).toBe(1);
      expect(errorOf(result).code).toBe("action_failed");
      expect(jsonOf<ActionEntry>(result)).toMatchObject({ type: "service.pages-check", status: "failed" });
    } finally {
      tools.handler = undefined;
    }
  });
});

describe("the checks that are ready to use", () => {
  const SIGN_IN = ["sign-in", "shop/web", "--path", "/login", "--page", "/account", "--user", "someone"];

  it("asks for what each of them is told", async () => {
    const visit = await asked(
      ...["first-visit", "shop/web", "--path", "/,/contact", "--accept", "Yes to all", "--refuse", "#no"],
      ...["--allow", "Matomo", "--allow", "Google consent mode"],
    );
    expect(visit.run).toEqual({
      kind: "first-visit",
      paths: ["/", "/contact"],
      accept: "Yes to all",
      refuse: "#no",
      allow: ["Matomo", "Google consent mode"],
    });
    expect((await asked("content-policy", "shop/web", "--enforce", "--no-accept")).run).toEqual({
      kind: "content-policy",
      enforce: true,
      keepUnaccepted: true,
    });
    await writeFile(join(folder, "policy.txt"), "default-src 'self';\n  script-src 'self' cdn.example.com\n");
    expect((await asked("content-policy", "shop/web", "--policy-file", "policy.txt")).run).toEqual({
      kind: "content-policy",
      policy: "default-src 'self'; script-src 'self' cdn.example.com",
    });
  });

  it("takes a password from this machine, and never in the command", async () => {
    const { result, run } = await asked(
      ...[...SIGN_IN, "--password-from", "CUSTOMER_PASSWORD", "--shows", "Log out", "--field", "code=#a=b"],
    );
    expect(run).toEqual({
      kind: "sign-in",
      path: "/login",
      page: "/account",
      user: "someone",
      password: "from here",
      shows: "Log out",
      fields: { code: "#a=b" },
    });
    expect(result.stdout + result.stderr).not.toContain("from here");

    const unset = await asked(...SIGN_IN, "--password-from", "NOT_SET");
    expect([unset.result.code, unset.run]).toEqual([2, undefined]);
    expect(unset.result.stderr).toContain("NOT_SET has no value here");
  });

  it.each([
    [["sign-in", "shop/web", "--page", "/a"], "--path"],
    [["sign-in", "shop/web", "--path", "/a", "--user", "b"], "--page"],
    [[...SIGN_IN], "--password-from"],
    [
      [...SIGN_IN, "--password-from", "CUSTOMER_PASSWORD", "--field", "otp=#otp"],
      "user, password, code, submit",
    ],
    [["content-policy", "shop/web", "--policy", "a", "--policy-file", "b"], "not both"],
    [["content-policy", "shop/web", "--policy-file", "nothing.txt"], "nothing.txt"],
  ])("says what is missing before anything is asked", async (argv, words) => {
    const { result, run } = await asked(...argv);
    expect([result.code, run]).toEqual([2, undefined]);
    expect(result.stderr).toContain(words);
  });

  it("says each point once, with what was seen of those that don't hold", async () => {
    const text = await textOf("first-visit", "shop/web");
    expect(text).toContain("First visit and cookies on ");
    expect(text).toContain("Points that hold: 9 of 10. Worth a look: 1. Don't hold: 0.");
    const lines = text.split("\n").filter((line) => /^(passed|warning) /.test(line));
    expect(lines).toHaveLength(10);
    expect(lines).toContainEqual(expect.stringMatching(/^warning +Before a choice, no other site .+fonts\./));
    // It is told apart from the project's own tests where the runs are listed.
    expect(await textOf("history", "shop/web")).toMatch(/First visit and cookies +passed, warnings: \d/);
  });

  it("fails when a point does, and says which on both screens or on one", async () => {
    const point = (device: string, more: object) => ({
      ...{
        code: "asked",
        device,
        page: null,
        outcome: "passed",
        reason: null,
        seen: [],
        more: 0,
        pictures: [],
      },
      ...more,
    });
    const points = [
      point("desktop", { code: "nothing-sent-before", outcome: "failed", seen: ["Tool: t.example.com/c"] }),
      point("phone", { code: "nothing-sent-before", outcome: "failed", seen: ["Tool: t.example.com/c"] }),
      point("desktop", {}),
      point("phone", { outcome: "undone", reason: "no-banner" }),
    ];
    const failed = await testsLeaving(
      { "results.json": { version: 1, problem: null, notes: [], points } },
      "first-visit",
      "shop/web",
    );
    expect(failed.code).toBe(1);
    expect(failed.stderr).toContain("some points of shop/web don't hold (1), or could not be seen (1)");
    expect(failed.stdout).toMatch(
      /failed +Before a choice, nothing is sent to a measurement tool +Tool: t\.ex/,
    );
    expect(failed.stdout).toMatch(/unseen +The visitor is asked to choose +on a phone only/);
  });
});

describe("the runs that are kept", () => {
  it("are listed from the newest, and each can be shown", async () => {
    const { runs } = await documentOf();
    expect(runs.length).toBeGreaterThan(2);

    expect(jsonOf(await tests("history", "shop/web"))).toEqual({ runs });
    const listed = (await textOf("history", "shop/web")).split("\n").filter((line) => /^\d{4}-/.test(line));
    expect(listed.map((line) => line.split(/\s+/).at(-1))).toEqual(runs.map(({ id }) => id));
    const failed = runs.find(({ kind, counts }) => kind === "pages" && counts.failed > 0) as TestRunDetail;
    expect(await textOf("shop/web", "--run", failed.id)).toContain("/missing");
    expect((await tests("shop/web", "--run", "unknown")).code).toBe(5);
  });

  it("give their pictures, under names that say what they show", async () => {
    await tests("pages", "shop/web", "--path", "/,/éco-conception");
    const run = (await documentOf()).latest as TestRunDetail;
    const output = join(folder, "pictures");

    const saved = await tests("pictures", "shop/web", "--output", "pictures");

    expect(saved.code).toBe(0);
    expect((await readdir(output)).sort()).toEqual([
      "01-home-desktop.png",
      "02-home-phone.png",
      "03-eco-conception-desktop.png",
      "04-eco-conception-phone.png",
    ]);
    expect(jsonOf(saved)).toMatchObject({
      run: run.id,
      folder: output,
      pictures: [{ path: join(output, "01-home-desktop.png"), title: "/", project: "desktop" }, {}, {}, {}],
    });
    const picture = await readFile(join(output, "01-home-desktop.png"));
    expect(picture.subarray(1, 4).toString("latin1")).toBe("PNG");
    expect(picture.length).toBeGreaterThan(100);

    // A picture somebody points to is never written over.
    const again = await tests("pictures", "shop/web", "--output", "pictures");
    expect(again.code).toBe(2);
    expect(errorOf(again).message).toContain("--output");
  });

  it("are named after the service and the time when no folder is given", async () => {
    const { folder: output } = jsonOf<{ folder: string }>(await tests("pictures", "shop/web"));

    expect(output.slice(folder.length + 1)).toMatch(/^shop-web-pictures-\d{4}-\d\d-\d\d-\d\d-\d\d$/);
  });

  it("say when there is nothing to save", async () => {
    const report = await tests("report", "shop/web");
    expect(report.code).toBe(5);
    expect(errorOf(report).message).toContain("no report");
    await panel.deploy("secret", "web");
    expect((await tests("pictures", "secret/web")).code).toBe(5);
  });
});

describe("what is checked", () => {
  it("changes one setting at a time", async () => {
    const changed = await tests("set", "shop/web", "--path", "/,/contact", "--after-deploy");
    expect(jsonOf<SiteTestSettings>(changed)).toEqual({
      paths: ["/", "/contact"],
      suiteFolder: null,
      afterDeploy: true,
    });

    await tests("set", "shop/web", "--no-after-deploy");
    expect((await documentOf()).settings).toEqual({
      paths: ["/", "/contact"],
      suiteFolder: null,
      afterDeploy: false,
    });
    expect(await textOf("shop/web")).toContain(
      "Pages a check opens: /, /contact. They are not checked after deployments.",
    );
  });

  it("is not changed by a command that says nothing, or both things", async () => {
    expect((await tests("set", "shop/web")).code).toBe(2);
    expect((await tests("set", "shop/web", "--after-deploy", "--no-after-deploy")).code).toBe(2);
    expect((await tests("set", "shop/web", "--path", "contact")).code).toBe(2);
    expect((await tests("set", "shop/web", "--grep", "Checkout")).code).toBe(2);
  });
});

describe("the project's own tests", () => {
  beforeAll(async () => {
    await cli.run(["create", "lab/site", "--box", "drupal"]);
    await cli.run(["deploy", "lab/site", "--wait"]);
  });

  it("run in a box's folder, and those that fail are told with their errors", async () => {
    await tests("set", "lab/site", "--folder", "/workspace/tests/e2e/");
    expect((await documentOf(BOX)).settings.suiteFolder).toBe("tests/e2e");

    const result = await tests("run", "lab/site", "--text");

    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      "The tests of lab/site did not pass: 1 failed, 1 unstable, 4 passed, 0 skipped",
    );
    const [, shown = ""] = result.stdout.split("tests (/workspace/tests/e2e) on http://localhost");
    expect(shown.indexOf("failed  Checkout › refuses an empty card number · desktop")).toBeGreaterThan(0);
    expect(shown).toContain("\n  checkout.spec.ts:16\n  Error: expect(locator).toBeVisible() failed\n");
    expect(shown).toContain("unstable  Checkout › keeps the cart after a reload · phone · passed on try 2");
    // What passed is counted, not listed.
    expect(shown).not.toContain("Home › shows the products");
    expect(await textOf("lab/site")).toContain(
      "Tests run from /workspace/tests/e2e when no folder is named.",
    );
  });

  it("are said to have stopped when something else than a test ended them", async () => {
    const result = await testsLeaving(
      {
        "suite.json": { playwright: null, skipped: [], problem: null },
        "results.json": {
          version: 1,
          status: "failed",
          total: 2,
          counts: { passed: 0, failed: 0, flaky: 0, skipped: 0 },
          tests: [],
          errors: ["The seed did not load."],
        },
      },
      "run",
      "lab/site",
    );

    const stopped = "The tests stopped on an error outside any of them.";
    expect(result.code).toBe(1);
    expect(result.stdout).toContain("Outside the tests:\n  The seed did not load.");
    expect(result.stderr).toContain(`The tests of lab/site did not pass: ${stopped}`);
    const [, newest] = (await textOf("history", "lab/site")).split("\n");
    expect(newest).toContain(stopped);
  });

  it("can be narrowed down, and given what they need", async () => {
    const { run } = await asked(
      ...["run", "lab/site", "--folder", "./e2e", "--grep", "Checkout, then pay", "--public", "--trace"],
      ...["--project", "phone, small", "--project", "desktop", "--file", "checkout.spec.ts"],
      ...["-e", "CUSTOMER=ada=1", "-e", "CUSTOMER_PASSWORD"],
    );

    expect(run).toEqual({
      kind: "suite",
      folder: "e2e",
      grep: "Checkout, then pay",
      projects: ["phone, small", "desktop"],
      files: ["checkout.spec.ts"],
      address: "public",
      trace: true,
      env: { CUSTOMER: "ada=1", CUSTOMER_PASSWORD: "from here" },
    });
  });

  it("are not given a variable that has no value here", async () => {
    const { result, run } = await asked("run", "lab/site", "-e", "NOT_SET_HERE");

    expect(result.code).toBe(2);
    expect(errorOf(result).message).toContain("NOT_SET_HERE");
    expect(run).toBeUndefined();
  });

  it("give their report, whole", async () => {
    const tools = panel.context.deps.tools as FakeTools;
    tools.handler = ({ args }) => {
      const output = args.find((arg) => arg.startsWith("--mount=") && arg.includes('"target=/output"'));
      const source = /"source=([^"]*)"/.exec(output ?? "")?.[1];
      if (args.includes("--entrypoint=node") && source !== undefined) {
        writeFileSync(join(source, "report.tar.gz"), Buffer.from([0x1f, 0x8b, 0xff, 0x00, 0xc3]));
      }
      return undefined;
    };
    try {
      await tests("run", "lab/site");
    } finally {
      tools.handler = undefined;
    }
    // A check of the pages since then has no report, and does not hide the one there is.
    await tests("pages", "lab/site");

    const saved = await tests("report", "lab/site", "--output", "kept/../lab.tar.gz", "--text");

    expect(saved.stdout).toContain("npx playwright show-report report/html");
    expect([...(await readFile(join(folder, "lab.tar.gz")))]).toEqual([0x1f, 0x8b, 0xff, 0x00, 0xc3]);
    expect(jsonOf<{ path: string }>(await tests("report", "lab/site")).path).toMatch(
      /lab-site-report-[\d-]+\.tar\.gz$/,
    );
  });

  it("are looked for in the workspace of a box only", async () => {
    expect(jsonOf(await tests("suites", "lab/site"))).toEqual(
      (await panel.session("GET", `${BOX}/suites`)).body,
    );
    const elsewhere = await tests("run", "shop/web");
    expect(elsewhere.code).toBe(2);
    expect(errorOf(elsewhere).message).toContain("--from");
  });
});

describe("tests sent from this machine", () => {
  let suite: string;

  beforeEach(async () => {
    suite = await mkdtemp(join(folder, "suite-"));
    const files: Record<string, string> = {
      "playwright.config.ts": "export default {};\n",
      "shop.spec.ts": "// tests\n",
      "node_modules/left-pad/index.js": "// a package\n",
      "test-results/old.png": "an old picture",
      "playwright-report/index.html": "an old report",
    };
    for (const [path, content] of Object.entries(files)) {
      await mkdir(join(suite, path, ".."), { recursive: true });
      await writeFile(join(suite, path), content);
    }
  });

  it("run beside any service, without what they left behind or had installed", async () => {
    let sent: Uint8Array | undefined;
    const result = await cli.run(["tests", "run", "shop/web", "--from", suite, "--playwright", "1.65.1"], {
      fetch: (input, init) => {
        if (String(input).endsWith("/tests/uploads")) {
          sent = init?.body as Uint8Array;
        }
        return fetch(input, init);
      },
    });

    expect(result.code).toBe(1);
    expect(jsonOf<TestRunDetail>(result)).toMatchObject({ sent: true, folder: ".", playwright: "1.65.1" });
    const packed = gunzipSync(sent as Uint8Array).toString("latin1");
    expect(packed).toContain("shop.spec.ts");
    for (const name of ["node_modules", "test-results", "playwright-report"]) {
      expect(packed, name).not.toContain(name);
    }
    expect(await textOf("shop/web")).toContain("tests (sent folder) on http://localhost");
  });

  it("are refused when a file may hold a secret, unless asked to send it", async () => {
    await writeFile(join(suite, ".env"), "PASSWORD=1\n");

    const refused = await asked("run", "shop/web", "--from", suite);
    expect(refused.result.code).toBe(2);
    expect(errorOf(refused.result).message).toContain(".env");
    expect(refused.run).toBeUndefined();

    const { run } = await asked("run", "shop/web", "--from", suite, "--include-secrets");
    expect(run).toMatchObject({ kind: "suite", upload: expect.any(String) });
    expect((await tests("run", "lab/site", "--include-secrets")).code).toBe(2);
  });

  it("have to be in a folder there is", async () => {
    const result = await tests("run", "shop/web", "--from", join(folder, "nowhere"));

    expect(result.code).toBe(2);
    expect(errorOf(result).message).toContain("nowhere");
  });
});

describe("who can run tests", () => {
  it("is whoever can deploy the project", async () => {
    const viewer = await panel.createMember("viewer@example.com", [{ project: "shop", role: "viewer" }]);
    const { token } = await panel.createKey({ name: "viewer" }, viewer);
    const { run } = cliFor({ url: panel.url, key: token }, folder, async () => undefined);

    expect((await run(["tests", "pages", "shop/web"])).code).toBe(4);
  });
});
