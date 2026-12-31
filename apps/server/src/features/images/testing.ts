import { spawnSync } from "node:child_process";
import type {
  ActionEntry,
  CreateImageRequest,
  ImageBuild,
  ImageBuilderList,
  ImageDestination,
  ImageList,
  ImageSettings,
  RepositoryRef,
  SaveImageBuilderRequest,
  StartImageBuildRequest,
} from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import type { FakeDriver } from "../../core/docker";
import type { ToolRequest, ToolResult } from "../../core/tools";
import type { FakeTools } from "../../core/tools/fake";
import {
  apiErrorOf,
  type CallOptions,
  type CallResult,
  call,
  createTestContext,
  setupAdmin,
  TEST_ORIGIN,
  type TestContext,
  type TestContextOptions,
} from "../../testing/harness";
import { joinNode, startPanel, type TestEngine, until } from "../../testing/nodes";
import { receiveGithubToken } from "../github/service";
import type { SimulatedRegistry } from "./oci/simulated";
import { queueOf } from "./queue";
import { type SimulatedImages, simulatedCommit, simulatedImagesOf } from "./simulated";
import { watchOf } from "./watch";

/** What the tests of images start from: a project, a registry and a server that builds. */

export const PROJECT = "shop";
export const IMAGE = "app";
export const REGISTRY = "registry.example.com";
/** What packs the code for another server to build. Nothing is built there without it. */
export const hasBsdtar = spawnSync("bsdtar", ["--version"]).error === undefined;

/** No word of anything else: whatever looks like a piece of it is hidden from the logs. */
export const REGISTRY_PASSWORD = "Kq7-vTz2-Lm9x";
export const LIMITS: SaveImageBuilderRequest = { cpus: 2, memoryMb: 4096, atOnce: 1, cacheGb: 20 };

export const RULES: NonNullable<CreateImageRequest["rules"]> = [
  { on: "tag", pattern: "v{version}", tags: ["{version}", "latest"] },
  { on: "branch", pattern: "main", tags: ["main", "main-{commit}"] },
];

const FINISHED = new Set<ImageBuild["status"]>(["succeeded", "failed", "cancelled"]);

/** Holds every build until it is told to go on, so that a test sees what happens meanwhile. */
export interface Gate {
  /** The builds that began, by the commit they were given. */
  readonly begun: string[];
  /** Lets one more build end, the first that began. */
  release(answer?: ToolResult): void;
  /** Lets all of them through from now on. */
  open(): void;
}

export function holdBuilds(images: SimulatedImages): Gate {
  const begun: string[] = [];
  const held: Array<(answer: ToolResult | undefined) => void> = [];
  let through = false;
  images.onBuild = ({ args, signal }: ToolRequest) => {
    begun.push(
      args
        .find((arg) => arg.startsWith("--label="))
        ?.split("=")
        .at(-1) ?? "",
    );
    return through
      ? undefined
      : new Promise<ToolResult | undefined>((resolve, reject) => {
          held.push(resolve);
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
  };
  return {
    begun,
    release: (answer) => held.shift()?.(answer),
    open: () => {
      through = true;
      for (const resolve of held.splice(0)) {
        resolve(undefined);
      }
    },
  };
}

export class ImagePanel {
  private pushes = 0;

  constructor(
    readonly context: TestContext,
    readonly admin: string,
    public app = context.app,
    public deps: AppDeps = context.deps,
  ) {}

  get images(): SimulatedImages {
    return simulatedImagesOf(this.deps);
  }

  /** The panel's own tools, whose simulated checkouts are the code of every image. */
  get tools(): FakeTools {
    return this.deps.tools as FakeTools;
  }

  registry(address = REGISTRY): SimulatedRegistry {
    return this.images.registries.at(address);
  }

  /** Has a simulated Docker find what the simulated registries hold, under the names they have it by. */
  servesTo(docker: FakeDriver): void {
    docker.askRegistry = (reference) => {
      const [, address = "", repository = "", tag = "", digest] =
        /^([^/]+)\/([^:@]+)(?::([^@]+))?(?:@(.+))?$/.exec(reference) ?? [];
      const found = digest ?? this.registry(address).tags(repository)[tag];
      return found === undefined ? { refusal: `manifest for ${reference} not found` } : { digest: found };
    };
  }

  call<T>(path: string, options: CallOptions = {}): Promise<CallResult<T>> {
    return call<T>(this.app, `/api/v1/${path}`, { cookie: this.admin, origin: TEST_ORIGIN, ...options });
  }

  /** The answer, or what went wrong in one line. */
  async ask<T>(path: string, options: CallOptions = {}): Promise<T> {
    const result = await this.call<T>(path, options);
    if (result.status >= 400) {
      const { code, message, fields } = apiErrorOf(result);
      throw new Error(`${path}: ${result.status} ${code} ${message} ${JSON.stringify(fields ?? {})}`);
    }
    return result.body;
  }

  async finished(action: Pick<ActionEntry, "id">): Promise<ActionEntry & { log: string }> {
    return until(
      () => this.ask<ActionEntry & { log: string }>(`actions/${action.id}`),
      ({ status }) => status !== "queued" && status !== "running",
    );
  }

  async addRegistry(
    name = "Ours",
    address = REGISTRY,
    username = "builder",
    password = REGISTRY_PASSWORD,
  ): Promise<ImageDestination> {
    return this.ask("image-destinations", { body: { name, address, username, password } });
  }

  async letBuild(server = "main", changes: Partial<SaveImageBuilderRequest> = {}): Promise<ActionEntry> {
    const action = await this.ask<ActionEntry>(`image-builders/${server}`, {
      method: "PUT",
      body: { ...LIMITS, ...changes },
    });
    return this.finished(action);
  }

  async builders(): Promise<ImageBuilderList["items"]> {
    return (await this.ask<ImageBuilderList>("image-builders")).items;
  }

  /** One more image, sent to the first registry unless told otherwise. */
  async addImage(changes: Partial<CreateImageRequest> = {}): Promise<ImageSettings> {
    const { items } = await this.ask<{ items: ImageDestination[] }>("image-destinations");
    return this.ask(`projects/${PROJECT}/images`, {
      body: {
        name: IMAGE,
        source: { type: "github", repository: "acme/shop" },
        targets: [{ destination: items[0]?.id ?? "", repository: "acme/shop" }],
        rules: RULES,
        ...changes,
      },
    });
  }

  /** One image for each of these names, of a repository of its own. */
  async addImages(...names: string[]): Promise<void> {
    const { items } = await this.ask<{ items: ImageDestination[] }>("image-destinations");
    for (const name of names) {
      await this.addImage({
        name,
        source: { type: "github", repository: `acme/${name}` },
        targets: [{ destination: items[0]?.id ?? "", repository: `acme/${name}` }],
      });
    }
  }

  /** Gives the panel a GitHub account, as if somebody had connected it now. */
  connectGithub(login = "octo"): void {
    receiveGithubToken(this.deps, { token: `ghp_${login}`, login, method: "token" });
  }

  list(): Promise<ImageList> {
    return this.ask("images");
  }

  /** What the panel does by itself every minute, that many minutes later. */
  async minutesLater(minutes: number): Promise<void> {
    this.context.advance(minutes * 60_000);
    await queueOf(this.deps).lookAgain();
  }

  /** Somebody pushes this to the repository. The commit is another one each time unless told. */
  push(
    kind: RepositoryRef["kind"],
    name: string,
    { repository = "github.com/acme/shop", commit }: { repository?: string; commit?: string } = {},
  ): string {
    this.pushes += 1;
    const pushed = commit ?? simulatedCommit(`push ${this.pushes}`);
    const refs = this.images.refsOf(`https://${repository}.git`);
    this.images.repositories.set(repository, [
      ...refs.filter((ref) => ref.kind !== kind || ref.name !== name),
      { kind, name, commit: pushed },
    ]);
    return pushed;
  }

  /** What the panel does by itself every few seconds, that many minutes later. */
  async looksLater(minutes = 0): Promise<void> {
    this.context.advance(minutes * 60_000);
    await watchOf(this.deps).tick();
  }

  start(
    ref: StartImageBuildRequest["ref"],
    changes: Partial<StartImageBuildRequest> = {},
    image = IMAGE,
  ): Promise<ImageBuild> {
    return this.ask(`projects/${PROJECT}/images/${image}/builds`, { body: { ref, ...changes } });
  }

  build(number: number, image = IMAGE): Promise<ImageBuild> {
    return this.ask(`projects/${PROJECT}/images/${image}/builds/${number}`);
  }

  settled({ number, imageName }: Pick<ImageBuild, "number" | "imageName">): Promise<ImageBuild> {
    return until(
      () => this.build(number, imageName),
      ({ status }) => FINISHED.has(status),
    );
  }

  /** Asks for a build and waits for its end. */
  async built(
    ref: StartImageBuildRequest["ref"],
    changes: Partial<StartImageBuildRequest> = {},
    image = IMAGE,
  ): Promise<ImageBuild> {
    return this.settled(await this.start(ref, changes, image));
  }

  /** The same panel after a hard stop, with the registries it had. */
  async restarted(): Promise<ImagePanel> {
    const { registries, repositories } = this.images;
    const runtime = await this.context.restart();
    const next = new ImagePanel(this.context, this.admin, runtime.app, runtime.deps);
    next.images.registries = registries;
    for (const [key, refs] of repositories) {
      next.images.repositories.set(key, refs);
    }
    return next;
  }
}

/** A panel with a project and nothing else. */
export async function openPanel(options: TestContextOptions = {}): Promise<ImagePanel> {
  const context = await createTestContext(options);
  const panel = new ImagePanel(context, await setupAdmin(context.app));
  await panel.ask("projects", { body: { name: PROJECT } });
  return panel;
}

/** The same with a registry, a server that builds and an image. */
export async function openWithImage(
  changes: Partial<CreateImageRequest> = {},
  limits: Partial<SaveImageBuilderRequest> = {},
  options: TestContextOptions = {},
): Promise<ImagePanel> {
  const panel = await openPanel(options);
  await panel.addRegistry();
  await panel.letBuild("main", limits);
  await panel.addImage(changes);
  return panel;
}

const NODE_ADDRESS = "203.0.113.7";

/** What a test opened, for it to close one after the other, the last first. */
export type Closing = Array<() => Promise<void>>;

/** A panel and one node, `far`, that builds: the panel's own server does not. */
export async function openWithNode(
  closing: Closing,
): Promise<{ panel: ImagePanel; far: TestEngine; there: SimulatedImages; cut(): void }> {
  const started = await startPanel();
  closing.push(() => started.context.close());
  const admin = await setupAdmin(started.context.app);
  const panel = new ImagePanel(started.context, admin);
  await panel.ask("projects", { body: { name: PROJECT } });
  const far = await joinNode(started, admin, "far", NODE_ADDRESS);
  closing.push(() => far.close());
  const there = simulatedImagesOf(far.context.deps);
  // The same registries for both, though not always the same way there.
  there.registries = panel.images.registries;
  await panel.addRegistry();
  const allowed = await panel.letBuild("far");
  if (allowed.status !== "succeeded") {
    throw new Error(`far does not build: ${allowed.error}`);
  }
  await panel.addImage();
  return { panel, far, there, cut: () => started.ssh.cut(NODE_ADDRESS) };
}

/** The panel's words for an answer it refused to give. */
export const refusalOf = async (answer: Promise<CallResult<unknown>>) => {
  const result = await answer;
  return { status: result.status, code: apiErrorOf(result)?.code };
};
