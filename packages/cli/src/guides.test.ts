import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { COMMANDS } from "./commands";
import { cliFor, type TestedCli } from "./testing";

const REPOSITORY = fileURLToPath(new URL("../../../", import.meta.url));
const GUIDES = [
  "docs/CLI.md",
  "docs/FIRST-APP.md",
  "docs/NODES.md",
  "packages/cli/README.md",
  "skills/opsifier-cli/SKILL.md",
] as const;

/** The files the guides name, as if they were in the folder the commands run in. */
const FILES = ["resources.json", "build.sh", "dump.sql", "dump.sql.gz", "photos.zip"];

const PANEL = "http://127.0.0.1:9";
let folder: string;
let cli: TestedCli;

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), "opsifier-guides-"));
  const project = join(folder, "project");
  await mkdir(project);
  await Promise.all(FILES.map((file) => writeFile(join(project, file), "{}")));
  const branchExample = (await read("docs/CLI.md"))
    .split("### Tracked dependencies")[1]
    ?.split("```json")[1]
    ?.split("```")[0];
  if (!branchExample) throw new Error("Missing tracked branch example");
  await writeFile(join(project, "branch.json"), branchExample);
  await mkdir(join(project, "e2e"));
  await writeFile(join(project, "e2e", "playwright.config.ts"), "export default {};");
  cli = cliFor({ url: PANEL, key: "opsifier_key" }, project, async () => undefined);
});

afterAll(() => rm(folder, { recursive: true, force: true }));

const read = (guide: string) => readFile(join(REPOSITORY, guide), "utf8");

/** What a guide gives to run: the lines of its shell examples, and the commands of its tables. */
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
    return line.startsWith("|") ? [...line.matchAll(/`([^`]+)`/g)].map(([, command = ""]) => command) : [];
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
        env: { OPSIFIER_URL: PANEL, OPSIFIER_API_KEY: "opsifier_key", OPSIFIER_SERVICE: "shop/web" },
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
