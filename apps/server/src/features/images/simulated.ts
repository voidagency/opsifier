import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { RepositoryRef } from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import { FakeTools, type ToolRequest, type ToolResult } from "../../core/tools";
import { GithubError, type HookTarget } from "../github/client";
import { tryRepositoryKey } from "../service-tabs/source/identity";
import { BUILDER, BUILDER_CONTAINER, BUILDER_VOLUME, BUILDKIT_IMAGE } from "./builder";
import { BUILD_FOLDER } from "./code";
import { type GithubHost, simulateGithub } from "./github";
import type { Fetch } from "./oci/client";
import { simulateRegistries } from "./oci/reach";
import { SimulatedRegistries } from "./oci/simulated";
import { simulateRoom } from "./room";

const MB = 1000 * 1000;
export const GB = 1000 * MB;

const ok = (lines: string[] = []): ToolResult => ({ exitCode: 0, tail: lines });

/** A commit nobody made, the same each time for the same words. */
export const simulatedCommit = (words: string): string => createHash("sha1").update(words).digest("hex");

/** What a repository nobody described holds, so that a panel without Docker has something to follow. */
const ordinaryRefs = (repository: string): RepositoryRef[] =>
  (
    [
      ["branch", "main"],
      ["branch", "develop"],
      ["tag", "v1.0.0"],
      ["tag", "v1.1.0"],
      ["tag", "v1.1.1"],
    ] as const
  ).map(([kind, name]) => ({ kind, name, commit: simulatedCommit(`${repository} ${name}`) }));

/** One field of what follows `--output=`, as BuildKit reads that line of CSV. */
const outputNames = (output: string): string[] => /"name=([^"]+)"/.exec(output)?.[1]?.split(",") ?? [];

/**
 * Stands in for the builder, the registries and the repositories of images: for a panel without Docker, and
 * for tests. What the panel asks of them is answered from here, and nothing else about it changes.
 */
export class SimulatedImages {
  /** The same for a panel and its nodes, once a test says so. */
  registries = new SimulatedRegistries();
  /** The branches and tags of each repository, by its host and path. The others hold the ordinary ones. */
  readonly repositories = new Map<string, RepositoryRef[]>();
  /** Repositories that let nobody in, by their host and path. */
  readonly closed = new Set<string>();
  /** Whether GitHub no longer takes the panel's account. The repositories anybody can read stay readable. */
  githubRefuses = false;
  readonly open = new Set<string>();
  /** How often GitHub was asked about that account. */
  signIns = 0;
  /** What GitHub calls when something is pushed, by its own number. */
  readonly hooks = new Map<number, HookTarget & { repository: string }>();
  /** GitHub's words to an account that may read repositories and not set such calls up. */
  hooksRefused: string | null = null;
  /** The hosts that don't answer this server, whatever it wants of them. */
  readonly unreachable = new Set<string>();
  /** How long the small piece of work takes, in seconds: here, with the builder's emulator and with the server's. */
  readonly speeds = { own: 0.4, bundled: 10.9, kernel: 3.5 };
  /** The size of the layers of whatever is built. */
  layers: readonly number[] = [31 * MB, 74 * MB, 12 * MB];
  /** What is free on this server's disk, and what the cache of its builder would give back of it. */
  freeBytes = 400 * GB;
  cacheBytes = 0;
  /** What is free where the code goes, once the builder has a disk of its own. */
  codeFreeBytes: number | null = null;
  /** How often that cache was emptied. */
  cleanings = 0;
  /** How many programs of its builds the kernel ended for want of memory. */
  kills = 0;
  /** Answers in place of a build when it returns something. */
  onBuild: ((request: ToolRequest) => ToolResult | undefined | Promise<ToolResult | undefined>) | undefined;
  /** How long a build takes. */
  buildMs = 0;
  /** The images it built, one after the other: no two are ever the same, as with real ones. */
  built = 0;

  /** The commit each checkout fetched, by the folder Git worked in. */
  private readonly fetched = new Map<string, string>();
  /** Whether the builder's own emulator was put out of its sight. */
  private aside = false;

  constructor(private readonly deps: AppDeps) {}

  readonly answer = async (request: ToolRequest): Promise<ToolResult | undefined> =>
    request.command === "git"
      ? this.git(request)
      : request.command === "docker"
        ? this.docker(request)
        : undefined;

  /** The branches and tags of a repository, given by its address. */
  refsOf(url: string): RepositoryRef[] {
    const key = tryRepositoryKey(url) ?? url;
    return this.repositories.get(key) ?? ordinaryRefs(key);
  }

  private assertGithubAnswers(): void {
    if (this.unreachable.has("github.com")) {
      throw new GithubError(0, "GitHub could not be reached.");
    }
    if (this.githubRefuses) {
      throw new GithubError(401, "Bad credentials");
    }
  }

  private changeHooks(id: number | null, repository: string): void {
    this.assertGithubAnswers();
    if (this.hooksRefused !== null) {
      throw new GithubError(403, this.hooksRefused);
    }
    if (id !== null && this.hooks.get(id)?.repository !== repository) {
      throw new GithubError(404, "Not Found");
    }
  }

  /** What GitHub answers to the account of the panel. */
  readonly github: GithubHost = {
    signIn: async () => {
      this.signIns += 1;
      this.assertGithubAnswers();
      return { login: "octocat", expiresAt: null };
    },
    createHook: async (_token, repository, target) => {
      this.changeHooks(null, repository);
      const id = Math.max(0, ...this.hooks.keys()) + 1;
      this.hooks.set(id, { ...target, repository });
      return id;
    },
    updateHook: async (_token, repository, id, target) => {
      this.changeHooks(id, repository);
      this.hooks.set(id, { ...target, repository });
    },
    deleteHook: async (_token, repository, id) => {
      this.changeHooks(id, repository);
      this.hooks.delete(id);
    },
  };

  readonly fetch: Fetch = async (address, init) => {
    if (this.unreachable.has(new URL(address).host)) {
      throw new TypeError("fetch failed");
    }
    return this.registries.fetch(address, init);
  };

  /** Git's words for a repository that can't be read now. Null when it can. */
  private refusal(url: string): string | null {
    const key = tryRepositoryKey(url) ?? url;
    const [host = ""] = key.split("/");
    if (this.unreachable.has(host)) {
      return `fatal: unable to access '${url}': Could not resolve host: ${host}`;
    }
    return this.closed.has(key) || (host === "github.com" && this.githubRefuses && !this.open.has(key))
      ? `fatal: Authentication failed for '${url}'`
      : null;
  }

  private git({ args, onLine }: ToolRequest): ToolResult | undefined {
    const verb = args.find((arg) => !arg.startsWith("-"));
    if (verb === "ls-remote" || verb === "fetch") {
      const refused = this.refusal(args[args.indexOf("--") + 1] ?? "");
      if (refused !== null) {
        return { exitCode: 128, tail: [refused] };
      }
    }
    if (verb === "ls-remote" && !args.includes("--symref") && !args.includes("--exit-code")) {
      const [url = "", ...wanted] = args.slice(args.indexOf("--") + 1);
      const lines = this.refsOf(url)
        .map(({ kind, name, commit }) => [`refs/${kind === "branch" ? "heads" : "tags"}/${name}`, commit])
        .filter(([full = ""]) => wanted.length === 0 || wanted.includes(full))
        .map(([full, commit]) => `${commit}\t${full}`);
      for (const line of lines) {
        onLine?.(line);
      }
      return ok(lines.slice(-40));
    }
    const folder = args.find((arg) => arg.startsWith("--git-dir="))?.slice("--git-dir=".length) ?? "";
    if (!basename(dirname(folder)).startsWith(BUILD_FOLDER)) {
      return undefined;
    }
    if (verb === "fetch") {
      this.fetched.set(folder, args.at(-1) ?? "");
      return ok();
    }
    const commit = this.fetched.get(folder);
    if (verb !== "rev-parse" || commit === undefined) {
      return undefined;
    }
    onLine?.(commit);
    return ok([commit]);
  }

  private async docker(request: ToolRequest): Promise<ToolResult | undefined> {
    const [verb, ...rest] = request.args;
    if (verb === "buildx" && rest.includes(BUILDER) && rest[0] === "rm") {
      return this.remove();
    }
    if (verb === "buildx" && rest.includes(BUILDER) && rest[0] === "create") {
      return this.create();
    }
    if (verb === "rm" && rest.includes(BUILDER_CONTAINER)) {
      return this.remove();
    }
    if (verb === "volume" && rest[0] === "rm" && rest.includes(BUILDER_VOLUME)) {
      return ok();
    }
    if (verb === "update" && rest.includes(BUILDER_CONTAINER)) {
      return ok();
    }
    if (verb === "exec" && rest[0] === BUILDER_CONTAINER) {
      return this.exec(rest.slice(1));
    }
    if (verb !== "buildx" || rest[0] !== "build" || !rest.includes(`--builder=${BUILDER}`)) {
      return undefined;
    }
    return request.args.includes("--output=type=cacheonly") ? this.time(request) : this.build(request);
  }

  /** What is run in the builder's own container, which has to be up for that. */
  private async exec([program, ...args]: readonly string[]): Promise<ToolResult | undefined> {
    const there = await this.deps.docker.inspectPlainContainer(BUILDER_CONTAINER);
    if (there?.state !== "running") {
      const reason =
        there === null ? `No such container: ${BUILDER_CONTAINER}` : `container ${there.id} is not running`;
      return { exitCode: 1, tail: [`Error response from daemon: ${reason}`] };
    }
    if (program === "df") {
      const free = Math.floor(this.freeBytes / 1024);
      return ok([
        "Filesystem           1024-blocks    Used Available Capacity Mounted on",
        `/dev/vda1            976562500 ${976562500 - free} ${free}  50% ${args.at(-1)}`,
      ]);
    }
    if (program === "buildctl") {
      const size = `${(this.cacheBytes / GB).toFixed(2)}GB`;
      if (args[0] === "prune") {
        this.cleanings += 1;
        this.freeBytes += this.cacheBytes;
        this.cacheBytes = 0;
      }
      return ok([`Reclaimable:\t${size}`, `Total:\t\t${size}`]);
    }
    if (program === "mv") {
      this.aside = args[1]?.includes("aside") === true;
      return ok();
    }
    // The counts of the control group its steps are in, which it prints once it has set what they may take.
    return program === "sh" || program === "cat"
      ? ok(["max 0", `oom ${this.kills}`, `oom_kill ${this.kills}`, "oom_group_kill 0"])
      : undefined;
  }

  private async remove(): Promise<ToolResult> {
    const { docker } = this.deps;
    const there = await docker.inspectPlainContainer(BUILDER_CONTAINER);
    if (there === null) {
      return { exitCode: 1, tail: [`ERROR: no builder "${BUILDER}" found`] };
    }
    await docker.stopContainer(there.id);
    await docker.removeContainer(there.id);
    return ok();
  }

  private async create(): Promise<ToolResult> {
    this.aside = false;
    const id = await this.deps.docker.createPlainContainer({
      name: BUILDER_CONTAINER,
      image: BUILDKIT_IMAGE,
      env: [],
      labels: {},
      binds: [],
      ports: [],
      networks: [],
      stopTimeoutSeconds: 10,
    });
    await this.deps.docker.startContainer(id);
    return ok([BUILDER]);
  }

  private async time({ args, onLine }: ToolRequest): Promise<ToolResult> {
    const { architecture } = await this.deps.docker.engineInfo();
    const own = args.includes(
      `--platform=linux/${/^(?:aarch64|arm64)$/.test(architecture) ? "arm64" : "amd64"}`,
    );
    const took = own ? this.speeds.own : this.aside ? this.speeds.kernel : this.speeds.bundled;
    onLine?.(`#5 ${took.toFixed(3)} opsifier-speed 1000.00 ${(1000 + took).toFixed(2)}`);
    return ok();
  }

  private async build(request: ToolRequest): Promise<ToolResult> {
    const { args, onLine, signal, env } = request;
    const instead = await this.onBuild?.(request);
    if (instead !== undefined) {
      for (const line of instead.tail) {
        onLine?.(line);
      }
      return instead;
    }
    const steps = [
      "load build definition",
      "load metadata of the base image",
      "RUN the steps",
      "export the image",
    ];
    for (const [index, step] of steps.entries()) {
      onLine?.(`#${index + 1} [${index + 1}/${steps.length}] ${step}`);
      if (this.buildMs > 0) {
        await sleep(this.buildMs / steps.length, undefined, { signal });
      }
      signal?.throwIfAborted();
      onLine?.(`#${index + 1} DONE`);
    }
    this.built += 1;
    const option = (name: string) => args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);
    let digest = "";
    for (const name of outputNames(option("--output") ?? "")) {
      const address = name.slice(0, name.indexOf("/"));
      digest = this.registries.at(address).push(name.slice(address.length + 1), {
        layers: this.layers,
        content: `${this.built} ${option("--platform")} ${env.BUILDX_CONFIG}`,
      });
      onLine?.(`#${steps.length + 1} pushing ${name}@${digest}`);
    }
    await writeFile(option("--metadata-file") ?? "", JSON.stringify({ "containerimage.digest": digest }));
    return ok();
  }
}

const known = new WeakMap<AppDeps, SimulatedImages>();

/** What stands in for the builder and the registries of a simulated panel. */
export function simulatedImagesOf(deps: AppDeps): SimulatedImages {
  const images = known.get(deps);
  if (images === undefined) {
    throw new Error("This panel builds real images.");
  }
  return images;
}

export function installImageSimulation(deps: AppDeps): void {
  if (deps.tools instanceof FakeTools && !known.has(deps)) {
    const images = new SimulatedImages(deps);
    known.set(deps, images);
    deps.tools.standIns.push(images.answer);
    simulateRegistries(deps, images.fetch);
    simulateGithub(deps, images.github);
    simulateRoom(deps, () => images.codeFreeBytes ?? images.freeBytes);
  }
}
