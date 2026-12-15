import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Duplex } from "node:stream";
import { BOX_WORKSPACE_PATH } from "@opsifier/contract";
import type { AppDeps } from "../../../core/context";
import { type ExecOptions, type ExecSession, FakeDriver } from "../../../core/docker";
import { Secrets } from "../../../core/secrets";
import { realTools } from "../../../core/tools";
import { framed } from "../../backups/testing";
import type { GitRemote } from "../source/build/git";
import type { Exchange } from "./exchange";
import { type RemoteOptions, withRemote } from "./remote";
import { type WorkspaceGit, workspaceGit } from "./workspace-git";

const ENVIRONMENT = {
  PATH: process.env.PATH ?? "",
  HOME: "/nonexistent",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
};
const SOMEONE = {
  GIT_AUTHOR_NAME: "Sam",
  GIT_AUTHOR_EMAIL: "sam@example.com",
  GIT_COMMITTER_NAME: "Sam",
  GIT_COMMITTER_EMAIL: "sam@example.com",
};

/** A repository, or a box's copy of one, as somebody at a keyboard works on it. */
export class LocalFolder {
  constructor(readonly path: string) {
    mkdirSync(path, { recursive: true });
  }

  git(...args: string[]): string {
    return execFileSync("git", args, {
      cwd: this.path,
      encoding: "utf8",
      env: { ...ENVIRONMENT, ...SOMEONE, GIT_ALLOW_PROTOCOL: "file" },
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  }

  at(...path: string[]): string {
    return join(this.path, ...path);
  }

  put(path: string, text: string | Buffer): void {
    mkdirSync(dirname(this.at(path)), { recursive: true });
    writeFileSync(this.at(path), text);
  }

  /** Writes the files, commits everything there is, and gives back the commit. */
  commit(message: string, files: Readonly<Record<string, string | Buffer>> = {}): string {
    for (const [path, text] of Object.entries(files)) {
      this.put(path, text);
    }
    this.git("add", "--all");
    this.git("commit", "--quiet", "--allow-empty", "--message", message);
    return this.git("rev-parse", "HEAD");
  }

  /** As many commits as there are messages, with nothing in them, on a `main` that had none. */
  commitAll(messages: readonly string[]): void {
    const stream = messages.map((message, index) =>
      [
        "commit refs/heads/main",
        `mark :${index + 1}`,
        `committer ${SOMEONE.GIT_COMMITTER_NAME} <${SOMEONE.GIT_COMMITTER_EMAIL}> ${1_760_000_000 + index} +0000`,
        `data ${Buffer.byteLength(message)}`,
        message,
        ...(index === 0 ? [] : [`from :${index}`]),
        "",
      ].join("\n"),
    );
    execFileSync("git", ["fast-import", "--quiet"], {
      cwd: this.path,
      env: ENVIRONMENT,
      input: stream.join(""),
      stdio: ["pipe", "pipe", "pipe"],
    });
  }
}

export interface LocalSetting {
  /** The repository everybody shares, with no files of its own. */
  shared: LocalFolder;
  url: string;
  /** Somebody else's copy of it, who commits and sends on their own. */
  colleague: LocalFolder;
  /** The box's workspace. */
  workspace: LocalFolder;
  git: WorkspaceGit;
  /** Everything that was run in the box. */
  execs: ExecOptions[];
  /** What the keys of the panel are sealed with. */
  secrets: Secrets;
  /** Where everything of it is, for a test to add to. */
  root: string;
  /** Called with each command before it runs in the box. */
  onExec: { before?: (options: ExecOptions) => void };
  dataDir: string;
  lines: string[];
  exchange(options?: RemoteOptions & { remote?: Partial<GitRemote>; folder?: string }): Exchange;
  clean(): void;
}

/**
 * A box and a repository that are folders of this machine. The programs the panel runs really run, in a
 * shell that finds the workspace's own folder where the box has it.
 */
export function localSetting(): LocalSetting {
  const root = mkdtempSync(join(tmpdir(), "opsifier-box-git-"));
  const dataDir = join(root, "data");
  const shared = new LocalFolder(join(root, "shared.git"));
  shared.git("init", "--quiet", "--bare", "--initial-branch=main", ".");
  const url = `file://${shared.path}`;
  const colleague = new LocalFolder(join(root, "colleague"));
  colleague.git("init", "--quiet", "--initial-branch=main", ".");
  colleague.git("remote", "add", "origin", url);
  const workspace = new LocalFolder(join(root, "workspace"));
  const execs: ExecOptions[] = [];
  const onExec: LocalSetting["onExec"] = {};
  const here = (value: string) => value.replaceAll(BOX_WORKSPACE_PATH, workspace.path);

  const docker = Object.assign(new FakeDriver(), {
    execAttach: async (options: ExecOptions): Promise<ExecSession> => {
      execs.push(options);
      onExec.before?.(options);
      const [program = "", ...args] = options.command.map(here);
      const given = Object.fromEntries(
        (options.env ?? []).map((entry) => {
          const end = entry.indexOf("=");
          return [entry.slice(0, end), here(entry.slice(end + 1))];
        }),
      );
      const child = spawn(program, args, { cwd: root, env: { ...ENVIRONMENT, ...given }, detached: true });
      child.stdin.on("error", () => {});
      const stream = new Duplex({
        read() {},
        write: (chunk: Buffer, _encoding, callback) => {
          child.stdin.write(chunk, () => callback());
        },
        final: (callback) => {
          child.stdin.end();
          callback();
        },
      });
      child.stdout.on("data", (chunk: Buffer) => stream.push(framed(1, chunk)));
      child.stderr.on("data", (chunk: Buffer) => stream.push(framed(2, chunk)));
      const exited = new Promise<number | null>((resolve) => {
        child.once("close", (code) => {
          stream.push(null);
          resolve(code);
        });
      });
      return {
        stream,
        resize: async () => {},
        exited: () => exited,
        terminate: async () => {
          process.kill(-(child.pid as number), "SIGKILL");
        },
      };
    },
  });
  const deps = {
    config: { dataDir } as AppDeps["config"],
    secrets: new Secrets(randomBytes(32)),
    tools: realTools,
    docker,
  };
  const target = { projectName: "shop", serviceName: "dev" };
  const lines: string[] = [];
  return {
    shared,
    url,
    colleague,
    workspace,
    git: workspaceGit(deps, target, "."),
    execs,
    secrets: deps.secrets,
    root,
    onExec,
    dataDir,
    lines,
    exchange: ({ remote: overrides, folder = ".", signal, ...options } = {}) => {
      const remote: GitRemote = { url, sealedKey: null, token: null, knownHosts: "", ...overrides };
      return {
        git: workspaceGit(deps, target, folder, signal),
        remote,
        reach: (use) =>
          withRemote(
            deps,
            remote,
            { allowProtocols: "file", log: (line) => lines.push(line), signal, ...options },
            use,
          ),
        log: (line) => lines.push(line),
      };
    },
    clean: () => rmSync(root, { recursive: true, force: true }),
  };
}

/** A repository with two branches, where `main` has two commits. */
export function publishSomething({ colleague }: LocalSetting): {
  first: string;
  second: string;
  side: string;
} {
  const first = colleague.commit("Start the site", {
    "README.md": "# Site\n",
    "src/index.php": "<?php\n",
  });
  colleague.git("branch", "side");
  const second = colleague.commit("Say hello", { "src/index.php": "<?php echo 'hello';\n" });
  colleague.git("switch", "--quiet", "side");
  const side = colleague.commit("Try something", { "side.txt": "side\n" });
  colleague.git("switch", "--quiet", "main");
  colleague.git("push", "--quiet", "origin", "main", "side");
  return { first, second, side };
}
