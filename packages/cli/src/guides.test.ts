import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readSeriesFile } from "@opsifier/contract/series-file";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { COMMANDS } from "./commands";
import { cliFor, type TestedCli } from "./testing";

const REPOSITORY = fileURLToPath(new URL("../../../", import.meta.url));
const GUIDES = [
  "docs/CLI.md",
  "docs/FIRST-APP.md",
  "docs/NODES.md",
  "docs/OUTSIDE-DELIVERIES.md",
  "docs/OUTSIDE-HANDOVERS.md",
  "docs/OUTSIDE-LOGS.md",
  "docs/OUTSIDE-SITES.md",
  "docs/PIPELINES.md",
  "docs/SANDBOXES.md",
  "docs/SERIES.md",
  "docs/HELD-MAIL.md",
  "docs/SITE-CHECKS.md",
  "packages/cli/README.md",
  "skills/opsifier-cli/SKILL.md",
] as const;

/** The files the guides name, as if they were in the folder the commands run in. */
const FILES = [
  "policy.txt",
  "resources.json",
  "build.sh",
  "dump.sql",
  "dump.sql.gz",
  "photos.zip",
  "change.tar.gz",
];

/** Those the command line reads before it asks the panel anything, so what is in them has to be right. */
const READ_FIRST = {
  "request.json": {
    key: "shop-test",
    service: "box",
    kind: "security-fix-composer",
    branchId: "0123456789abcdefghijk",
    advisory: "DEMO-2026-0101",
    update: {
      folder: ".",
      manager: "composer",
      packages: [{ name: "example/image-tools", to: "exact", version: "1.4.3" }],
    },
  },
  "site.json": { host: "www.shop.example", name: "Shop", expectations: [{ kind: "page", path: "/" }] },
  "program.json": { steps: { current: "cat version", deliver: 'echo "$VERSION" >version' } },
  "profile.json": {
    autonomy: "paused",
    decidedOn: "2025-01-01",
    decisionSource: "Change 123",
    approvers: { role: "admin", userIds: [] },
    windows: [],
    blackouts: [],
    targets: [{ role: "staging", origin: "https://example.org", hosting: "other", accessRef: "staging" }],
    branches: ["0123456789abcdefghijk"],
    trackerProjects: ["shop"],
    supervisor: "Operations",
    host: "Host",
    cdn: null,
    hazards: [],
  },
  "recipe.yml": {
    name: "Contact form",
    projects: ["shop", "blog"],
    checks: [{ name: "Form", in: "web", run: "form" }],
  },
  ".opsifier.yml": {
    version: 1,
    roots: [{ directory: ".", manager: "npm" }],
    tests: ["npm test"],
    checks: { pages: [{ path: "/" }] },
    build: { kind: "docker", dockerfile: "Dockerfile", tag: "release-{sha}" },
    minimum: [],
  },
};

/** What the guides have a command read from this machine, and never write in it. */
const GIVEN = { TESTER_PASSWORD: "not a real one", TESTER_KEY: "JBSWY3DPEHPK3PXP" };

const PANEL = "http://127.0.0.1:9";
let folder: string;
let cli: TestedCli;

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), "opsifier-guides-"));
  const project = join(folder, "project");
  await mkdir(project);
  await Promise.all(FILES.map((file) => writeFile(join(project, file), "{}")));
  for (const [file, content] of Object.entries(READ_FIRST)) {
    await writeFile(join(project, file), JSON.stringify(content));
  }
  const branchExample = (await read("docs/CLI.md"))
    .split("### Tracked dependencies")[1]
    ?.split("```json")[1]
    ?.split("```")[0];
  if (!branchExample) throw new Error("Missing tracked branch example");
  await writeFile(join(project, "branch.json"), branchExample);
  const handover = (await read("docs/OUTSIDE-HANDOVERS.md")).split("```json")[1]?.split("```")[0];
  if (!handover) throw new Error("Missing handover example");
  await writeFile(join(project, "handover.json"), handover);
  await mkdir(join(project, "e2e"));
  await writeFile(join(project, "e2e", "playwright.config.ts"), "export default {};");
  cli = cliFor({ url: PANEL, key: "opsifier_key" }, project, async () => undefined);
});

afterAll(() => rm(folder, { recursive: true, force: true }));

const read = (guide: string) => readFile(join(REPOSITORY, guide), "utf8");

/** A sentence can speak of a command without giving one to run: "`opsifier box set` changes it". */
function isOnlyNamed(command: string): boolean {
  const [, name, ...rest] = command.split(/\s+/);
  const verbs: readonly string[] = COMMANDS.find((each) => each.name === name)?.verbs ?? [];
  return rest.every((word) => verbs.includes(word));
}

/** What a guide gives to run: the lines of its shell examples, and the commands of its tables and sentences. */
function commandsOf(markdown: string): string[] {
  let inShell = false;
  const found = markdown.split("\n").flatMap((line) => {
    if (line.startsWith("```")) {
      inShell = !inShell && /^```(sh|bash)$/.test(line);
      return [];
    }
    if (inShell) {
      return line.split("&&");
    }
    const quoted = [...line.matchAll(/`([^`]+)`/g)].map(([, command = ""]) => command);
    return line.startsWith("|") ? quoted : quoted.filter((command) => !isOnlyNamed(command));
  });
  // A line with a <placeholder> is a form, not something to run.
  return found.map((line) => line.trim()).filter((line) => /^opsifier [^<]*$/.test(line));
}

/** The arguments a shell would give the command: quotes taken off, up to a comment, a pipe or a file. */
function argumentsOf(command: string): string[] {
  const words = command.match(/(?:"[^"]*"|'[^']*'|[^\s"'])+/g) ?? [];
  const end = words.findIndex((word) => /^[#|>]/.test(word));
  // Only the outer quotes go: the ones inside are part of the word, as in '{"to": "edge"}'.
  return words
    .slice(1, end === -1 ? undefined : end)
    .map((word) => word.replace(/"([^"]*)"|'([^']*)'/g, (_, double, single) => double ?? single));
}

describe.each(GUIDES)("%s", (guide) => {
  it("only gives commands that are complete and that exist", async () => {
    const commands = commandsOf(await read(guide));
    expect(commands.length).toBeGreaterThan(0);

    const wrong: string[] = [];
    for (const command of commands) {
      const result = await cli.run(argumentsOf(command), {
        env: {
          OPSIFIER_URL: PANEL,
          OPSIFIER_API_KEY: "opsifier_key",
          OPSIFIER_SERVICE: "shop/web",
          ...GIVEN,
        },
        credentialsFile: join(folder, "keys", "credentials.json"),
        readSecret: async () => "opsifier_key",
        // A panel that answers nothing: what stops before it is asked was written wrong.
        fetch: async () => new Response("{}", { status: 500 }),
      });
      if (result.code === 2) {
        wrong.push(`${command}\n  ${result.stderr.trim()}`);
      }
    }

    expect(wrong).toEqual([]);
  });
});

describe("the guide to series", () => {
  it("only gives recipes that can be followed", async () => {
    const guides = `${await read("docs/SERIES.md")}\n${await read("docs/SITE-CHECKS.md")}`;
    const recipes = [...guides.matchAll(/^```yaml\n([\s\S]*?)^```$/gm)];
    expect(recipes.length).toBeGreaterThan(2);
    expect(recipes.flatMap(([, recipe = ""]) => readSeriesFile(recipe).issues)).toEqual([]);
  });
});

describe("the command line's guide", () => {
  it("speaks of every command there is", async () => {
    const guide = await read("docs/CLI.md");

    for (const { name, group } of COMMANDS) {
      if (group !== "hidden") {
        expect(guide, name).toMatch(new RegExp(`opsifier ${name}\\b`));
      }
    }
  });
});
