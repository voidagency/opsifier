import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import type { FakeExecReply, FakeExecResponder } from "../../core/docker";
import type { ToolRequest, ToolResult } from "../../core/tools";
import { repositoryKey } from "../service-tabs/source/identity";
import { differenceOf, summaryOf } from "./simulated-diff";

const LOCAL = "refs/heads/";
const TRACKED = "refs/remotes/origin/";
const DAY = 86_400;
const FILE_MODE = "100644";
const NO_OBJECT = "0".repeat(40);
/** How git is told where the token is, when there is one. */
const TOKEN_FILE = /^store --file=/;

type Files = ReadonlyMap<string, string>;

interface Commit {
  sha: string;
  parent: Commit | null;
  author: string;
  /** In seconds. */
  at: number;
  message: string;
  files: Files;
}

type Branches = Map<string, Commit>;

const subjectOf = ({ message }: Commit): string => message.split("\n", 1)[0] ?? "";
const hashOf = (content: string): string => createHash("sha1").update(content).digest("hex");

/** A commit and everything before it, the newest first. */
function historyOf(tip: Commit | undefined): Commit[] {
  const commits: Commit[] = [];
  for (let commit = tip ?? null; commit !== null; commit = commit.parent) {
    commits.push(commit);
  }
  return commits;
}

/** What `tip` has and none of the others do. */
function onlyIn(tip: Commit | undefined, others: Iterable<Commit>): Commit[] {
  const known = new Set([...others].flatMap(historyOf));
  return historyOf(tip).filter((commit) => !known.has(commit));
}

/**
 * Git for a panel without Docker: the repositories that boxes are linked to, made up the first time one
 * is read, and everything that is ever committed. It knows the commands the panel uses, and answers in
 * Git's own words, so what reads them here is what reads the real ones. Every repository finds its
 * commits in this one place, so what goes from one to another is only where its branches are.
 */
export class SimulatedGit {
  private readonly commits = new Map<string, Commit>();
  private readonly shared = new Map<string, Branches>();

  constructor(
    private readonly now: () => number,
    /** The files a repository has when it is first read. */
    private readonly startingFiles: (url: string) => Files,
  ) {}

  find(sha: string): Commit | undefined {
    return this.commits.get(sha);
  }

  commit(
    parent: Commit | null,
    files: Files,
    { message, author, daysAgo = 0 }: { message: string; author: string; daysAgo?: number },
  ): Commit {
    const at = Math.floor(this.now() / 1000) - daysAgo * DAY;
    const sha = hashOf(JSON.stringify([parent?.sha, message, author, at, ...files]));
    const commit = { sha, parent, author, at, message, files };
    this.commits.set(sha, commit);
    return commit;
  }

  private branchesAt(url: string): Branches {
    const key = repositoryKey(url);
    const known = this.shared.get(key);
    if (known !== undefined) {
      return known;
    }
    const author = "Sam Example";
    const files = this.startingFiles(url);
    const readme = "# Example site\n\nRun the checks before you push anything.\n";
    const first = this.commit(null, files, { message: "Start the site", author, daysAgo: 40 });
    const main = this.commit(first, new Map([...files, ["README.md", readme]]), {
      message: "Say how to work on it",
      author,
      daysAgo: 12,
    });
    const next = this.commit(main, new Map([...main.files, ["docs/next.md", "# What comes next\n"]]), {
      message: "Write down what comes next",
      author,
      daysAgo: 3,
    });
    const branches = new Map([
      ["main", main],
      ["develop", next],
    ]);
    this.shared.set(key, branches);
    return branches;
  }

  /** Answers for a repository at the other end, or leaves it to whoever else simulates git. */
  async reach({ args, env, onLine }: ToolRequest): Promise<ToolResult | undefined> {
    const say = (lines: string[], exitCode = 0): ToolResult => {
      for (const line of lines) {
        onLine?.(line);
      }
      return { exitCode, tail: lines };
    };
    const [first = "", command, ...rest] = args;
    if (first === "ls-remote" && command === "--symref") {
      const branches = [...this.branchesAt(rest[1] ?? "")];
      return say([
        `ref: ${LOCAL}main\tHEAD`,
        ...branches.map(([name, { sha }]) => `${sha}\t${LOCAL}${name}`),
      ]);
    }
    if (!first.startsWith("--git-dir=") || !first.endsWith("/copy.git")) {
      return undefined;
    }
    switch (command) {
      case "commit-tree":
        return say([hashOf(rest.join(" "))]);
      case "bundle":
        if (rest[0] === "create") {
          const everything = [...this.commits.values()].flatMap(({ files }) => [...files.values()]);
          await writeFile(rest[2] ?? "", `# v2 git bundle\n\n${everything.join("")}`);
        }
        return say([]);
      case "log":
        return say(this.describe(rest));
      case "push": {
        const url = rest[rest.indexOf("--") + 1] ?? "";
        // Anybody can read this repository over HTTPS. Writing to it takes a token, whichever it is.
        if (url.startsWith("https://") && !Object.values(env).some((value) => TOKEN_FILE.test(value))) {
          const { origin } = new URL(url);
          return say([`fatal: could not read Username for '${origin}': terminal prompts disabled`], 128);
        }
        return rest.includes("--dry-run") ? say([]) : this.takePush(rest, say);
      }
      default:
        return say([]);
    }
  }

  private describe(args: readonly string[]): string[] {
    const [tip, ...known] = args.filter((arg) => !arg.startsWith("-")).map((sha) => this.find(sha));
    const others = known.filter((commit) => commit !== undefined);
    return onlyIn(tip, others).flatMap((commit) => [
      `${commit.sha.slice(0, 7)} ${commit.author}: ${subjectOf(commit)}`,
      ...summaryOf(commit.parent?.files ?? new Map(), commit.files),
    ]);
  }

  private takePush(
    args: readonly string[],
    say: (lines: string[], exitCode?: number) => ToolResult,
  ): ToolResult {
    const [url = "", refspec = ""] = args.slice(args.indexOf("--") + 1);
    const [sha = "", ref = ""] = refspec.split(":");
    const branches = this.branchesAt(url);
    const branch = ref.slice(LOCAL.length);
    const commit = this.find(sha);
    const before = branches.get(branch);
    if (commit === undefined || (before !== undefined && !historyOf(commit).includes(before))) {
      return say([`!\t${refspec}\t[rejected] (fetch first)`, "error: failed to push some refs"], 1);
    }
    branches.set(branch, commit);
    return say([`To ${url}`, ` \t${refspec}\t${before === undefined ? "[new branch]" : "done"}`, "Done"]);
  }
}

/** A repository in a box's workspace. */
interface Checkout {
  branch: string;
  local: Branches;
  tracked: Branches;
  defaultBranch: string | null;
  settings: Map<string, string>;
}

interface GitCall {
  git: SimulatedGit;
  at: Checkout;
  /** The files next to the repository, by their path from there. */
  folder: { files(): Map<string, string>; put(path: string, content: string | undefined): void };
  args: readonly string[];
  input: string;
  env: ReadonlyMap<string, string>;
}

const ok = (output = ""): FakeExecReply => ({ output, exitCode: 0 });
const lines = (entries: readonly string[]): FakeExecReply =>
  ok(entries.map((entry) => `${entry}\n`).join(""));
const refuse = (errors: readonly string[], exitCode = 128): FakeExecReply => ({
  output: "",
  errors: `${errors.join("\n")}\n`,
  exitCode,
});

const headOf = ({ at }: Pick<GitCall, "at">): Commit | undefined => at.local.get(at.branch);

/** A commit by whatever a command called it. */
function commitOf(call: Pick<GitCall, "at" | "git">, name: string): Commit | undefined {
  return name === "HEAD"
    ? headOf(call)
    : name.startsWith(TRACKED)
      ? call.at.tracked.get(name.slice(TRACKED.length))
      : call.git.find(name);
}

const waiting = (call: Pick<GitCall, "at">): Commit[] => onlyIn(headOf(call), call.at.tracked.values());

function status({ at, folder, args }: GitCall): FakeExecReply {
  const head = headOf({ at });
  const now = folder.files();
  const asked = args.includes("--") ? args.slice(args.indexOf("--") + 1) : null;
  const paths = [...new Set([...(head?.files.keys() ?? []), ...now.keys()])].sort();
  const entries = paths.flatMap((path) => {
    const before = head?.files.get(path);
    const after = now.get(path);
    if (before === after || (asked !== null && !asked.includes(path))) {
      return [];
    }
    if (before === undefined) {
      return [`? ${path}`];
    }
    const [code, mode] = after === undefined ? [".D", "000000"] : [".M", FILE_MODE];
    const object = hashOf(before);
    return [`1 ${code} N... ${FILE_MODE} ${FILE_MODE} ${mode} ${object} ${object} ${path}`];
  });
  return ok(
    [`# branch.oid ${head?.sha ?? "(initial)"}`, `# branch.head ${at.branch}`, ...entries]
      .map((entry) => `${entry}\0`)
      .join(""),
  );
}

function refs({ at }: GitCall): FakeExecReply {
  const named = [
    ...[...at.local].map(([name, commit]) => [`${LOCAL}${name}`, commit] as const),
    ...[...at.tracked].map(([name, commit]) => [`${TRACKED}${name}`, commit] as const),
  ].sort(([, a], [, b]) => b.at - a.at);
  const start = at.defaultBranch === null ? undefined : at.tracked.get(at.defaultBranch);
  return lines([
    ...named.map(([name, { sha }]) => `${name}\0${sha}\0`),
    ...(start === undefined ? [] : [`${TRACKED}HEAD\0${start.sha}\0${TRACKED}${at.defaultBranch}`]),
  ]);
}

function config({ at, args }: GitCall): FakeExecReply {
  const [first = "", ...rest] = args;
  if (first === "-z") {
    return ok([...at.settings].map(([name, value]) => `${name}\n${value}\0`).join(""));
  }
  if (first === "--get") {
    const value = at.settings.get(rest[0] ?? "");
    return value === undefined ? { output: "", exitCode: 1 } : lines([value]);
  }
  at.settings.set(first, rest[0] ?? "");
  return ok();
}

function log(call: GitCall): FakeExecReply {
  return ok(
    waiting(call)
      .map((commit) =>
        [commit.sha, new Date(commit.at * 1000).toISOString(), commit.author, subjectOf(commit)].join("\n"),
      )
      .join("\0"),
  );
}

function revList(call: GitCall): FakeExecReply {
  const { args } = call;
  const range = args.at(-1) ?? "";
  if (args.includes("--left-right")) {
    const [from, to] = range.split("...").map((name) => commitOf(call, name));
    const apart = [onlyIn(from, to === undefined ? [] : [to]), onlyIn(to, from === undefined ? [] : [from])];
    return lines([apart.map(({ length }) => length).join("\t")]);
  }
  if (args.includes("--max-count=1")) {
    return lines(
      waiting(call)
        .slice(0, 1)
        .map(({ sha }) => sha),
    );
  }
  const counted = args.includes("--not") ? waiting(call) : historyOf(commitOf(call, range));
  return lines([String(counted.length)]);
}

function diff({ at, folder, args }: GitCall): FakeExecReply {
  const path = args.at(-1) ?? "";
  const before = args.includes("--no-index") ? undefined : headOf({ at })?.files.get(path);
  return {
    output: differenceOf(path, before, folder.files().get(path)),
    exitCode: args.includes("--no-index") ? 1 : 0,
  };
}

function commit({ git, at, folder, args, input, env }: GitCall): FakeExecReply {
  const head = headOf({ at });
  const now = folder.files();
  const files = new Map(head?.files);
  for (const path of input.split("\0").filter(Boolean)) {
    const content = now.get(path);
    if (content === undefined) {
      files.delete(path);
    } else {
      files.set(path, content);
    }
  }
  const message = args.find((arg) => arg.startsWith("--message="))?.slice("--message=".length) ?? "";
  at.local.set(
    at.branch,
    git.commit(head ?? null, files, { message, author: env.get("GIT_AUTHOR_NAME") ?? "" }),
  );
  return ok();
}

function committed({ at }: GitCall): FakeExecReply {
  const head = headOf({ at });
  const before = head?.parent?.files;
  const paths = [...new Set([...(before?.keys() ?? []), ...(head?.files.keys() ?? [])])].sort();
  return ok(
    paths
      .filter((path) => before?.get(path) !== head?.files.get(path))
      .map((path) => {
        const kind = before?.has(path) !== true ? "A" : head?.files.has(path) === true ? "M" : "D";
        return `${kind}\0${path}\0`;
      })
      .join(""),
  );
}

/** Puts the files of a commit in the folder. What nobody committed comes along, or stops it. */
function checkOut(call: GitCall, target: Commit, force: boolean): FakeExecReply | null {
  const before = headOf(call)?.files ?? new Map<string, string>();
  const now = call.folder.files();
  const moving = [...new Set([...before.keys(), ...target.files.keys()])].filter(
    (path) => before.get(path) !== target.files.get(path),
  );
  const changed = moving.filter((path) => now.get(path) !== before.get(path));
  if (changed.length > 0 && !force) {
    const [unknown, known] = [
      changed.filter((path) => !before.has(path)),
      changed.filter((path) => before.has(path)),
    ];
    return refuse(
      [
        ...(known.length === 0
          ? []
          : [
              "error: Your local changes to the following files would be overwritten by checkout:",
              ...known.map((path) => `\t${path}`),
            ]),
        ...(unknown.length === 0
          ? []
          : [
              "error: The following untracked working tree files would be overwritten by checkout:",
              ...unknown.map((path) => `\t${path}`),
            ]),
        "Aborting",
      ],
      1,
    );
  }
  for (const path of moving) {
    call.folder.put(path, target.files.get(path));
  }
  return null;
}

function switchTo(call: GitCall): FakeExecReply {
  const { at, args } = call;
  const name = args[args.indexOf(args.includes("--create") ? "--create" : "--no-guess") + 1] ?? "";
  const target = args.includes("--track")
    ? at.tracked.get(name)
    : args.includes("--create")
      ? headOf(call)
      : at.local.get(name);
  if (target !== undefined) {
    const refused = checkOut(call, target, args.includes("--force"));
    if (refused !== null) {
      return refused;
    }
    at.local.set(name, target);
  }
  at.branch = name;
  return ok();
}

function merge(call: GitCall): FakeExecReply {
  const target = commitOf(call, call.args.at(-1) ?? "");
  if (target === undefined) {
    return refuse(["merge: that is not something we can merge"], 1);
  }
  const before = headOf(call)?.files ?? new Map<string, string>();
  const refused = checkOut(call, target, false);
  if (refused !== null) {
    return refused;
  }
  call.at.local.set(call.at.branch, target);
  return lines(summaryOf(before, target.files));
}

function updateRefs({ git, at, args, input }: GitCall): FakeExecReply {
  const set = (name: string, sha: string) => {
    const commit = git.find(sha);
    if (commit !== undefined) {
      at.tracked.set(name.slice(TRACKED.length), commit);
    }
  };
  if (!args.includes("--stdin")) {
    set(args[0] ?? "", args[1] ?? "");
    return ok();
  }
  const fields = input.split("\0");
  for (const [index, field] of fields.entries()) {
    const [verb, name = ""] = field.split(" ");
    if (verb === "update") {
      set(name, fields[index + 1] ?? "");
    } else if (verb === "delete") {
      at.tracked.delete(name.slice(TRACKED.length));
    }
  }
  return ok();
}

/** The commits that wait, as a file that says where they start from. */
function bundle(call: GitCall): FakeExecReply {
  if (call.args[0] !== "create") {
    return ok();
  }
  const from = waiting(call).at(-1)?.parent;
  return lines([
    "# v2 git bundle",
    ...(from == null ? [] : [`-${from.sha} ${subjectOf(from)}`]),
    `${headOf(call)?.sha ?? NO_OBJECT} HEAD`,
    "",
    "PACK",
  ]);
}

const COMMANDS: Readonly<Record<string, (call: GitCall) => FakeExecReply>> = {
  status,
  "for-each-ref": refs,
  config,
  log,
  "rev-list": revList,
  "rev-parse": (call) => lines([headOf(call)?.sha ?? NO_OBJECT]),
  "merge-base": (call) => ({
    output: "",
    exitCode: historyOf(headOf(call)).some(({ sha }) => sha === call.args[1]) ? 0 : 1,
  }),
  diff,
  add: () => ok(),
  reset: () => ok(),
  commit,
  "diff-tree": committed,
  switch: switchTo,
  merge,
  bundle,
  "update-ref": updateRefs,
  "symbolic-ref": ({ at, args }) => {
    at.defaultBranch = args[1]?.slice(TRACKED.length) ?? null;
    return ok();
  },
  "cat-file": ({ git, args, input }) =>
    args[0] === "-e"
      ? { output: "", exitCode: 1 }
      : lines(
          input
            .split("\n")
            .filter(Boolean)
            .map((sha) => (git.find(sha) === undefined ? `${sha} missing` : sha)),
        ),
  grep: () => ({ output: "", exitCode: 1 }),
};

/** The repositories in one workspace, next to files that other programs work on too. */
export class SimulatedCheckouts {
  private readonly checkouts = new Map<string, Checkout>();

  constructor(
    private readonly git: SimulatedGit,
    private readonly files: Map<string, string>,
  ) {}

  /** `git -C <folder> <command> …` */
  answer([, folder = ".", ...given]: readonly string[], env: readonly string[]): FakeExecResponder {
    const [command = "", ...args] = given.filter((arg) => arg !== "--literal-pathspecs");
    return (input) => {
      if (command === "init") {
        const branch = args.find((arg) => arg.startsWith("--initial-branch="))?.split("=")[1] ?? "main";
        this.checkouts.set(folder, {
          branch,
          local: new Map(),
          tracked: new Map(),
          defaultBranch: null,
          settings: new Map(),
        });
        return ok();
      }
      const at = this.checkouts.get(folder);
      const run = COMMANDS[command];
      if (at === undefined) {
        return refuse(["fatal: not a git repository (or any of the parent directories): .git"]);
      }
      return run === undefined
        ? refuse([`git: '${command}' is not a git command. See 'git --help'.`], 1)
        : run({
            git: this.git,
            at,
            folder: this.filesIn(folder),
            args,
            input,
            env: new Map(
              env.map((entry) => [entry.slice(0, entry.indexOf("=")), entry.slice(entry.indexOf("=") + 1)]),
            ),
          });
    };
  }

  private filesIn(folder: string): GitCall["folder"] {
    const start = folder === "." ? "" : `${folder}/`;
    return {
      files: () =>
        new Map(
          [...this.files].flatMap(([path, content]) =>
            path.startsWith(start) ? [[path.slice(start.length), content] as const] : [],
          ),
        ),
      put: (path, content) => {
        if (content === undefined) {
          this.files.delete(`${start}${path}`);
        } else {
          this.files.set(`${start}${path}`, content);
        }
      },
    };
  }

  /** The little that a clone does to `.git` itself. `aside` is the folder it is made in. */
  answerScript(script: string, folder: string, aside: string): FakeExecReply | undefined {
    const unfinished = folder === "." ? aside : `${folder}/${aside}`;
    if (script.includes("--absolute-git-dir")) {
      return ok();
    }
    if (script.startsWith('[ -e "$1/.git" ]')) {
      return { output: "", exitCode: this.checkouts.has(folder) ? 0 : 1 };
    }
    if (script.startsWith('[ ! -e "$1/.git" ]')) {
      const made = this.checkouts.get(unfinished);
      if (made !== undefined) {
        this.checkouts.set(folder, made);
        this.checkouts.delete(unfinished);
      }
      return ok();
    }
    if (script.startsWith('rm -rf -- "$1/$2"')) {
      if (script.includes('mv -- "$1/.git"')) {
        this.checkouts.delete(folder);
      }
      this.checkouts.delete(unfinished);
      return ok();
    }
    return undefined;
  }
}
