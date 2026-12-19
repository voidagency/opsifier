import { BOX_WORKSPACE_PATH, boxModule, DEFAULT_PLAYWRIGHT_VERSION, pinnedRelease } from "@opsifier/contract";
import type { ExecOptions, FakeExecReply, FakeExecResponder } from "../../core/docker";
import { isNewer } from "../service-tabs/box-dependencies/versions";
import { SimulatedCheckouts, type SimulatedGit } from "./simulated-git";
import type { StoredBox } from "./spec";

/**
 * A workspace for a box that only exists on the simulated driver: a Composer project for a box with PHP
 * and an npm one for a box with Node, in memory, and what their package managers would answer about
 * them. The packages and their vulnerabilities are made up. The answers are in the managers' own formats,
 * so what reads them here is what reads the real ones.
 */

interface SimulatedPackage {
  name: string;
  /** Null when another package brought it in. */
  constraint: string | null;
  development?: boolean;
  version: string;
  /** The newest one the constraint allows, where there is one. */
  compatible?: string;
  latest?: string;
  advisory?: { id: string; severity: string; title: string; fixedIn: string };
  abandoned?: string;
  /** What its manager answers to updating it, in place of doing so. */
  refusal?: readonly string[];
}

type Kind = "composer" | "npm";

interface SimulatedProject {
  kind: Kind;
  packages: SimulatedPackage[];
}

const FILE_NAMES: Readonly<Record<Kind, readonly [manifest: string, lock: string]>> = {
  composer: ["composer.json", "composer.lock"],
  npm: ["package.json", "package-lock.json"],
};

/** The browser tests a project with Node.js has. Nothing in a simulated box runs or reads them. */
const SUITE_PATTERN = "playwright.config.*";
const SUITE_FOLDER = "tests/e2e";
const SUITE_FILE = "playwright.config.ts";

const composerPackages = (): SimulatedPackage[] => [
  {
    name: "example/calendar",
    constraint: "^2.0",
    version: "2.0.1",
    compatible: "2.1.0",
    refusal: [
      "Your requirements could not be resolved to an installable set of packages.",
      "",
      "  Problem 1",
      "    - Root composer.json requires example/calendar ^2.0 -> satisfiable by example/calendar[2.1.0].",
      "    - example/calendar 2.1.0 requires ext-gmp * -> it is missing from your system. Install or enable PHP's gmp extension.",
    ],
  },
  {
    name: "example/framework",
    constraint: "^10.2",
    version: "10.2.1",
    compatible: "10.3.0",
    latest: "11.0.2",
  },
  { name: "example/http-client", constraint: "^3.1", version: "3.1.0", compatible: "3.2.0" },
  {
    name: "example/image-tools",
    constraint: "^1.4",
    version: "1.4.2",
    compatible: "1.4.3",
    advisory: {
      id: "DEMO-2026-0101",
      severity: "high",
      title: "Example advisory: a crafted image runs code on the server",
      fixedIn: "1.4.3",
    },
  },
  {
    name: "example/mail-bridge",
    constraint: "^1.0",
    version: "1.0.4",
    abandoned: "example/mailer",
  },
  { name: "example/testing", constraint: "^5.0", development: true, version: "5.0.0", latest: "6.0.0" },
  {
    name: "example/yaml",
    constraint: null,
    version: "4.1.0",
    compatible: "4.1.3",
    advisory: {
      id: "DEMO-2026-0102",
      severity: "medium",
      title: "Example advisory: a nested document takes all the memory",
      fixedIn: "4.1.3",
    },
  },
];

const npmPackages = (): SimulatedPackage[] => [
  {
    name: "example-bundler",
    constraint: "^5.0.0",
    development: true,
    version: "5.0.0",
    compatible: "5.2.1",
    latest: "6.0.0",
  },
  { name: "example-slider", constraint: "^2.1.0", version: "2.1.0", compatible: "2.1.4" },
  {
    name: "example-parser",
    constraint: null,
    version: "1.0.2",
    compatible: "1.0.5",
    advisory: {
      id: "DEMO-2026-0103",
      severity: "critical",
      title: "Example advisory: a crafted file pollutes every object",
      fixedIn: "1.0.5",
    },
  },
];

/** A change the npm project makes to one of its packages, kept with patch-package as a file of its own. */
const PATCH = { file: "patches/example-slider+2.1.0.patch", name: "example-slider", version: "2.1.0" };
const PATCH_PROGRAM = "node_modules/.bin/patch-package";
const PATCH_CONTENT = `diff --git a/node_modules/example-slider/index.js b/node_modules/example-slider/index.js
--- a/node_modules/example-slider/index.js
+++ b/node_modules/example-slider/index.js
@@ -1 +1 @@
-export const loop = false;
+export const loop = true;
`;

/** What patch-package says of that change, which only suits the version it was made for. */
function applyPatch(packages: readonly SimulatedPackage[]): { lines: string[]; applied: boolean } {
  const installed = packages.find(({ name }) => name === PATCH.name)?.version;
  const start = ["patch-package 8.0.0", "Applying patches..."];
  return installed === PATCH.version
    ? { lines: [...start, `${PATCH.name}@${PATCH.version} ✔`], applied: true }
    : {
        lines: [
          ...start,
          "",
          `**ERROR** Failed to apply patch for package ${PATCH.name} at path`,
          "",
          `    node_modules/${PATCH.name}`,
          "",
          "  Info:",
          `    Patch file: ${PATCH.file}`,
          `    Patch was made for version: ${PATCH.version}`,
          `    Installed version: ${installed}`,
          "",
          "---",
          "patch-package finished with 1 error(s).",
        ],
        applied: false,
      };
}

const said = (lines: readonly string[], exitCode = 0): FakeExecReply => ({
  output: `${lines.join("\n")}\n`,
  exitCode,
});
const json = (value: unknown, exitCode = 0): FakeExecReply =>
  said([JSON.stringify(value, null, 4)], exitCode);

const asked = (args: readonly string[]): string[] => args.filter((arg) => !arg.startsWith("-"));

const within = (folder: string, name: string): string => (folder === "." ? name : `${folder}/${name}`);

function projectFiles(folder: string, { kind, packages }: SimulatedProject): Array<[string, string]> {
  const contents = kind === "composer" ? composerFiles(packages) : npmFiles(packages);
  return FILE_NAMES[kind].map((name, index) => [within(folder, name), contents[index] ?? ""]);
}

/** What the workspace of a box with these modules starts with. */
export function simulatedFiles({ php, node }: Pick<StoredBox["modules"], "php" | "node">) {
  const theme = php === null ? "." : "theme";
  return new Map([
    ...(php === null ? [] : projectFiles(".", { kind: "composer", packages: composerPackages() })),
    ...(node === null
      ? []
      : [
          ...projectFiles(theme, { kind: "npm", packages: npmPackages() }),
          [within(theme, PATCH.file), PATCH_CONTENT] as const,
        ]),
  ]);
}

export class SimulatedWorkspace {
  /** Every file, by its path. What a project is at is read from its own, whoever wrote them last. */
  private readonly files: Map<string, string>;
  private readonly checkouts: SimulatedCheckouts;

  constructor(
    private readonly modules: StoredBox["modules"],
    git: SimulatedGit,
  ) {
    this.files = simulatedFiles(modules);
    this.checkouts = new SimulatedCheckouts(git, this.files);
  }

  /** Answers a command run in the workspace, or leaves it to whoever else can. */
  answer({
    command,
    env = [],
  }: Pick<ExecOptions, "command" | "env">): FakeExecReply | FakeExecResponder | undefined {
    // How every command enters its folder: `sh -c <script> sh <folder> <program> <arguments>`.
    const [shell, , , , directory, program, ...args] = command;
    if (shell !== "sh" || program === undefined || directory?.startsWith(BOX_WORKSPACE_PATH) !== true) {
      return undefined;
    }
    const folder = directory.slice(BOX_WORKSPACE_PATH.length + 1) || ".";
    switch (program) {
      case "find": {
        if (args.includes(SUITE_PATTERN)) {
          return {
            output: this.modules.node === null ? "" : `./${SUITE_FOLDER}/${SUITE_FILE}\0`,
            exitCode: 0,
          };
        }
        const names = Object.values(FILE_NAMES).flat();
        const found = [...this.files.keys()].filter((path) => names.includes(path.split("/").at(-1) ?? ""));
        return { output: found.map((path) => `./${path}\0`).join(""), exitCode: 0 };
      }
      case "cat": {
        const content = this.files.get(within(folder, args[0] ?? ""));
        return content === undefined
          ? said([`cat: can't open '${args[0]}': No such file or directory`], 1)
          : { output: content, exitCode: 0 };
      }
      case "sh":
        return this.answerShell(folder, args);
      case "git":
        return this.checkouts.answer(args, env);
      case "node":
        return this.answerNode(folder, args);
      case PATCH_PROGRAM: {
        const { lines, applied } = applyPatch(this.open(folder, "npm")?.packages ?? []);
        return said(lines, applied || !args.includes("--error-on-fail") ? 0 : 1);
      }
      case "composer":
      case "npm": {
        const project = this.open(folder, program);
        const reply = (program === "composer" ? composerAnswer : npmAnswer)(project, args);
        for (const [path, content] of project === undefined ? [] : projectFiles(folder, project)) {
          this.files.set(path, content);
        }
        return reply;
      }
      default:
        return undefined;
    }
  }

  /** Its version, or what the panel has it say: the version each of these packages is installed at. */
  private answerNode(folder: string, [option, , ...names]: readonly string[]): FakeExecReply | undefined {
    const { node } = this.modules;
    if (node === null) {
      return undefined;
    }
    if (option === "--version") {
      const build = boxModule("node").versions.find(({ version }) => version === node.version);
      return said([`v${pinnedRelease(build?.pin ?? "")}`]);
    }
    const packages = this.open(folder, "npm")?.packages ?? [];
    return said(
      packages.filter(({ name }) => names.includes(name)).map(({ name, version }) => `${name} ${version}`),
    );
  }

  private answerShell(
    folder: string,
    [, script = "", , ...names]: readonly string[],
  ): FakeExecReply | FakeExecResponder | undefined {
    if (script.includes("command -v")) {
      const present = [
        ...(this.modules.php?.extensions.includes("composer") === true ? ["composer"] : []),
        ...(this.modules.node === null ? [] : ["npm", ...this.modules.node.extensions]),
      ];
      return said(names.filter((name) => present.includes(name)));
    }
    if (script === 'cat > "$1"') {
      return (content) => {
        this.files.set(within(folder, names[0] ?? ""), content);
        return said([]);
      };
    }
    if (script.includes("node_modules/@playwright/test")) {
      return said(folder === SUITE_FOLDER ? [DEFAULT_PLAYWRIGHT_VERSION] : []);
    }
    return script === "[ -d node_modules ]"
      ? said([])
      : this.checkouts.answerScript(script, names[0] ?? ".", names[1] ?? "");
  }

  /** A project as its files have it, with what is made up about the packages they name. */
  private open(folder: string, kind: Kind): SimulatedProject | undefined {
    const [manifest, lock] = FILE_NAMES[kind].map((name) => this.files.get(within(folder, name)));
    if (manifest === undefined || lock === undefined) {
      return undefined;
    }
    const { constraints, versions } = (kind === "composer" ? readComposer : readNpm)(
      JSON.parse(manifest),
      JSON.parse(lock),
    );
    const known = kind === "composer" ? composerPackages() : npmPackages();
    return {
      kind,
      packages: known.flatMap((entry) => {
        const version = versions.get(entry.name);
        return version === undefined
          ? []
          : [
              {
                ...entry,
                constraint: constraints[entry.name] ?? null,
                version,
                compatible:
                  entry.compatible && isNewer(entry.compatible, version) ? entry.compatible : undefined,
                latest: version === entry.latest ? undefined : entry.latest,
              },
            ];
      }),
    };
  }
}

interface ProjectState {
  constraints: Record<string, string>;
  versions: Map<string, string>;
}

interface Locked {
  name: string;
  version: string;
}

const readComposer = (
  manifest: { require: Record<string, string>; "require-dev": Record<string, string> },
  lock: { packages: Locked[]; "packages-dev": Locked[] },
): ProjectState => ({
  constraints: { ...manifest.require, ...manifest["require-dev"] },
  versions: new Map([...lock.packages, ...lock["packages-dev"]].map(({ name, version }) => [name, version])),
});

const readNpm = (
  manifest: { dependencies: Record<string, string>; devDependencies: Record<string, string> },
  lock: { packages: Record<string, { version: string }> },
): ProjectState => ({
  constraints: { ...manifest.dependencies, ...manifest.devDependencies },
  versions: new Map(
    Object.entries(lock.packages).map(([path, { version }]) => [path.replace("node_modules/", ""), version]),
  ),
});

function composerFiles(packages: readonly SimulatedPackage[]): [string, string] {
  const required = (development: boolean) =>
    Object.fromEntries(
      packages
        .filter((entry) => entry.constraint !== null && (entry.development ?? false) === development)
        .map(({ name, constraint }) => [name, constraint]),
    );
  const locked = (development: boolean) =>
    packages
      .filter((entry) => (entry.development ?? false) === development)
      .map(({ name, version }) => ({ name, version, type: "library" }));
  return [
    `${JSON.stringify({ name: "example/site", require: required(false), "require-dev": required(true) }, null, 4)}\n`,
    `${JSON.stringify({ packages: locked(false), "packages-dev": locked(true) }, null, 4)}\n`,
  ];
}

function npmFiles(packages: readonly SimulatedPackage[]): [string, string] {
  const required = (development: boolean) =>
    Object.fromEntries(
      packages
        .filter((entry) => entry.constraint !== null && (entry.development ?? false) === development)
        .map(({ name, constraint }) => [name, constraint]),
    );
  const root = { name: "theme", dependencies: required(false), devDependencies: required(true) };
  return [
    `${JSON.stringify({ ...root, scripts: { postinstall: "patch-package" } }, null, 2)}\n`,
    `${JSON.stringify(
      {
        name: "theme",
        lockfileVersion: 3,
        packages: {
          "": root,
          ...Object.fromEntries(
            packages.map(({ name, version, development }) => [
              `node_modules/${name}`,
              { version, ...(development === true ? { dev: true } : {}) },
            ]),
          ),
        },
      },
      null,
      2,
    )}\n`,
  ];
}

const isVulnerable = ({ advisory, version }: SimulatedPackage): boolean =>
  advisory !== undefined && advisory.fixedIn !== version;

/** Whether its newest version is allowed since its constraint was widened, which is written first. */
function isWidened({ constraint, latest }: SimulatedPackage): boolean {
  const major = latest?.split(".")[0];
  return major !== undefined && constraint?.startsWith(`^${major}`) === true;
}

/** Moves a package to the newest version it is now allowed, and says what it was at. */
function move(entry: SimulatedPackage): { from: string; to: string } | null {
  const from = entry.version;
  const widened = isWidened(entry);
  const to = widened ? entry.latest : entry.compatible;
  if (to === undefined) {
    return null;
  }
  entry.version = to;
  entry.compatible = undefined;
  if (widened) {
    entry.latest = undefined;
  }
  return { from, to };
}

function composerAnswer(
  project: SimulatedProject | undefined,
  [verb, ...args]: readonly string[],
): FakeExecReply | undefined {
  if (project === undefined) {
    return said(["Composer could not find a composer.json file in this folder"], 1);
  }
  const { packages } = project;
  const upgrade = ({ name }: SimulatedPackage, from: string, to: string) =>
    `  - Upgrading ${name} (${from} => ${to})`;
  switch (verb) {
    case "show":
      return json({ installed: [] });
    case "outdated":
      return json({
        locked: packages
          .filter(({ constraint }) => constraint !== null)
          .map(({ name, version, compatible, latest, abandoned }) => ({
            name,
            "direct-dependency": true,
            version,
            latest: latest ?? compatible ?? version,
            abandoned: abandoned ?? false,
          })),
      });
    case "audit": {
      const vulnerable = packages.filter(isVulnerable);
      return json(
        {
          advisories: Object.fromEntries(
            vulnerable.map(({ name, advisory }) => [
              name,
              [
                {
                  advisoryId: advisory?.id,
                  packageName: name,
                  affectedVersions: `<${advisory?.fixedIn}`,
                  title: advisory?.title,
                  cve: null,
                  link: null,
                  severity: advisory?.severity,
                },
              ],
            ]),
          ),
          abandoned: Object.fromEntries(
            packages.flatMap(({ name, abandoned }) => (abandoned === undefined ? [] : [[name, abandoned]])),
          ),
        },
        vulnerable.length > 0 ? 1 : 0,
      );
    }
    case "require":
      for (const [name, constraint] of asked(args).map((requested) => requested.split(":"))) {
        const entry = packages.find((candidate) => candidate.name === name);
        if (entry !== undefined && constraint !== undefined) {
          entry.constraint = constraint;
        }
      }
      return said(["./composer.json has been updated"]);
    case "install":
      return said([
        "Installing dependencies from lock file (including require-dev)",
        "Nothing to install, update or remove",
      ]);
    case "why-not":
      return said([]);
    case "update": {
      if (args.includes("--dry-run")) {
        const movable = packages.filter(({ compatible }) => compatible !== undefined);
        return said([
          "Loading composer repositories with package information",
          "Updating dependencies",
          `Lock file operations: 0 installs, ${movable.length} updates, 0 removals`,
          ...movable.map((entry) => upgrade(entry, entry.version, entry.compatible ?? "")),
        ]);
      }
      const targets = new Map(
        asked(args).map((arg) => {
          const [name, exact] = arg.split(":");
          return [name, exact] as const;
        }),
      );
      const chosen = packages.filter(({ name }) => targets.has(name));
      const refusal = chosen.find((entry) => entry.refusal !== undefined)?.refusal;
      if (refusal !== undefined) {
        return said(
          ["Loading composer repositories with package information", "Updating dependencies", ...refusal],
          2,
        );
      }
      const moved = chosen.flatMap((entry) => {
        const exact = targets.get(entry.name);
        if (exact !== undefined) {
          if (!entry.compatible || isNewer(exact, entry.compatible)) return [];
          const from = entry.version;
          entry.version = exact;
          if (entry.compatible === exact) entry.compatible = undefined;
          return [upgrade(entry, from, exact)];
        }
        const step = move(entry);
        return step === null ? [] : [upgrade(entry, step.from, step.to)];
      });
      return said([
        "Loading composer repositories with package information",
        "Updating dependencies",
        `Lock file operations: 0 installs, ${moved.length} updates, 0 removals`,
        ...moved,
        "Writing lock file",
        "Installing dependencies from lock file (including require-dev)",
        "Generating autoload files",
      ]);
    }
    default:
      return undefined;
  }
}

function npmAnswer(
  project: SimulatedProject | undefined,
  [verb, ...args]: readonly string[],
): FakeExecReply | undefined {
  if (project === undefined) {
    return said(["npm error enoent Could not read package.json"], 254);
  }
  const { packages } = project;
  const names = asked(args);
  switch (verb) {
    case "outdated": {
      const outdated = packages.filter(
        ({ name, constraint, compatible, latest }) =>
          (names.length === 0 ? constraint !== null : names.includes(name)) &&
          (compatible ?? latest) !== undefined,
      );
      return json(
        Object.fromEntries(
          outdated.map(({ name, version, compatible, latest }) => [
            name,
            {
              current: version,
              wanted: compatible ?? version,
              latest: latest ?? compatible ?? version,
              dependent: "theme",
            },
          ]),
        ),
        outdated.length > 0 ? 1 : 0,
      );
    }
    case "audit": {
      const vulnerable = packages.filter(isVulnerable);
      return json(
        {
          auditReportVersion: 2,
          vulnerabilities: Object.fromEntries(
            vulnerable.map(({ name, advisory, constraint }) => [
              name,
              {
                name,
                severity: advisory?.severity,
                isDirect: constraint !== null,
                via: [
                  {
                    source: advisory?.id,
                    name,
                    title: advisory?.title,
                    severity: advisory?.severity,
                    range: `<${advisory?.fixedIn}`,
                  },
                ],
              },
            ]),
          ),
        },
        vulnerable.length > 0 ? 1 : 0,
      );
    }
    case "install":
    case "update": {
      const installs = verb === "install";
      const chosen = packages.filter((entry) =>
        installs ? isWidened(entry) || entry.constraint === entry.compatible : names.includes(entry.name),
      );
      const moved = chosen.filter((entry) => move(entry) !== null).length;
      return said([
        // Only an install runs the project's own scripts.
        ...(installs ? ["> theme@ postinstall", "> patch-package", "", ...applyPatch(packages).lines] : []),
        `changed ${moved} ${moved === 1 ? "package" : "packages"} in 1s`,
      ]);
    }
    default:
      return undefined;
  }
}
