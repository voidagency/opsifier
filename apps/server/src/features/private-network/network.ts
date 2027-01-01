import type { PrivateNetworkProblem, PrivateNetworkProblemCode } from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import type { NetworkInfo } from "../../core/docker";
import type { LinkNetwork, LinkNetworkState } from "../../core/link/protocol";
import { runInDatabase as runInContainer } from "../databases/exec";
import { SharedRun } from "../nodes/shared-run";
import { ensureProjectNetwork } from "../projects/network";
import { findProject } from "../projects/repo";
import { helperImage } from "../server/disk";
import { configFolder, type FindAddress, findAddress, metFolder, removeConfig, writeConfig } from "./config";
import {
  childNames,
  digest,
  discard,
  ensureLocalNetwork,
  imageToKeep,
  isAsMade,
  listOwn,
  makeGateway,
  makeStandIn,
  settleGatewayNetworks,
} from "./containers";
import { networkIdentity } from "./identity";
import { GATEWAY_CONTAINER, LOCAL_NETWORK, standInContainer } from "./names";
import { networkOf } from "./plan";
import { STATUS_PROGRAM } from "./programs";
import { heldNetwork } from "./repo";

/** Even when nothing changed: somebody may have removed one of its containers. */
const CHECK_EVERY_MS = 5 * 60_000;
/** After something went wrong. */
const RETRY_AFTER_MS = 60_000;
/** Two servers find each other in a few seconds. Until then, one that has just started isn't missed yet. */
const FIRST_CONTACT_MS = 15_000;

/** What went wrong, as something somebody can act on. */
class NetworkFailure extends Error {
  constructor(
    readonly code: PrivateNetworkProblemCode,
    message: string,
  ) {
    super(message);
    this.name = "NetworkFailure";
  }
}

const TAKEN_PORT = /port is already allocated|address already in use/i;
const TAKEN_RANGE = /pool overlaps|overlaps with other|address space/i;

function problemOf(error: unknown): PrivateNetworkProblem {
  const detail = error instanceof Error ? error.message : String(error);
  if (error instanceof NetworkFailure) {
    return { code: error.code, detail };
  }
  const code = TAKEN_PORT.test(detail) ? "port_taken" : TAKEN_RANGE.test(detail) ? "range_taken" : "failed";
  return { code, detail };
}

const CODES: ReadonlySet<string> = new Set<PrivateNetworkProblemCode>(["no_wireguard", "failed"]);

/** Reads what a gateway answers: a problem of its own, the time there, then one line per server it knows. */
export function readStatus(
  output: string,
  peers: LinkNetwork["peers"],
): Pick<LinkNetworkState, "problem" | "seen"> {
  const lines = output.split("\n");
  const middle = lines.findIndex((line) => /^=\d+$/.test(line));
  const [code = "", ...said] = middle > 0 ? lines.slice(0, middle) : [];
  const now = Number(lines[middle]?.slice(1));
  const byKey = new Map(peers.map(({ key, address }) => [key, address]));
  const seen = lines.slice(middle + 1).flatMap((line) => {
    const [key = "", at = ""] = line.split("\t");
    const address = byKey.get(key);
    // A zero stands for never.
    return address === undefined || !/^[1-9]\d*$/.test(at)
      ? []
      : [{ address, secondsAgo: Math.max(0, now - Number(at)) }];
  });
  return {
    problem: CODES.has(code)
      ? { code: code as PrivateNetworkProblemCode, detail: said.join(" ").trim().slice(0, 500) || null }
      : null,
    seen,
  };
}

/**
 * This server's part in the private network, on the panel as on a node: a gateway that holds the tunnel to
 * each of the others, and one small container for each of their services that its own can call. It is
 * brought in line in the background, and goes on by itself between two changes, with or without the panel.
 */
export class PrivateNetwork {
  /** Replaced in tests. */
  find: FindAddress = findAddress;
  private readonly settling = new SharedRun(() => this.settle());
  private problem: PrivateNetworkProblem | null = null;
  /** What was last put in place, and when that was last checked. */
  private settled: string | null = null;
  private checkedAt = 0;
  private timer: NodeJS.Timeout | undefined;
  private closed = false;

  constructor(private readonly deps: AppDeps) {}

  boot(): void {
    this.refresh();
    this.schedule(CHECK_EVERY_MS);
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    clearTimeout(this.timer);
    await this.settling.idle();
  }

  /** What this server has to have, as the panel says: on the panel itself, worked out on the spot. */
  wanted(): LinkNetwork | null {
    return this.deps.config.link === null ? networkOf(this.deps, null) : heldNetwork(this.deps.db);
  }

  /** Brings it in line without anybody waiting for it. What goes wrong is kept, and tried again. */
  refresh(): void {
    this.settling.run().catch(() => {});
  }

  /** The same, for whoever needs it there before going on. */
  async ensure(): Promise<void> {
    this.settled = null;
    await this.settling.run();
    if (this.problem !== null) {
      throw new NetworkFailure(this.problem.code, this.problem.detail ?? this.problem.code);
    }
  }

  private schedule(afterMs: number): void {
    clearTimeout(this.timer);
    if (this.closed) {
      return;
    }
    this.timer = setTimeout(() => {
      this.refresh();
      this.schedule(this.problem === null ? CHECK_EVERY_MS : RETRY_AFTER_MS);
    }, afterMs);
    this.timer.unref();
  }

  private async settle(): Promise<void> {
    if (this.closed) {
      return;
    }
    try {
      const wanted = this.wanted();
      const asked = JSON.stringify(wanted);
      const isRecent = this.deps.now() - this.checkedAt < CHECK_EVERY_MS;
      if (this.settled === asked && (wanted === null || isRecent)) {
        return;
      }
      await (wanted === null ? this.takeDown() : this.putUp(wanted));
      this.settled = asked;
      this.checkedAt = this.deps.now();
      this.problem = null;
    } catch (error) {
      this.settled = null;
      const problem = problemOf(error);
      if (JSON.stringify(problem) !== JSON.stringify(this.problem)) {
        this.deps.logger.warn({ err: error }, "The private network is not in place on this server");
      }
      this.problem = problem;
      this.schedule(RETRY_AFTER_MS);
    }
  }

  private async putUp(network: LinkNetwork): Promise<void> {
    const { deps } = this;
    const { docker } = deps;
    const running = await docker.inspectPlainContainer(GATEWAY_CONTAINER);
    // All of them come from one image, so that a server never keeps more than one for them.
    const image = imageToKeep(running) ?? (await helperImage(deps));
    if (image === null) {
      throw new NetworkFailure("no_image", "The image this panel runs from could not be told.");
    }
    await ensureLocalNetwork(docker);
    await writeConfig(deps, network, networkIdentity(deps), this.find);

    const { exports, standIns, port } = network;
    const networks = new Map<string, NetworkInfo>();
    for (const project of new Set([...exports, ...standIns].map((entry) => entry.project))) {
      const owner = findProject(deps.db, project) ?? { name: project, closedNetwork: false };
      networks.set(project, await ensureProjectNetwork(docker, owner));
    }

    const made = { image, port, folder: configFolder(deps), metFolder: metFolder(deps) };
    const gatewayMadeFrom = digest(made);
    if (!isAsMade(running, gatewayMadeFrom)) {
      await makeGateway(docker, { ...made, madeFrom: gatewayMadeFrom });
    }
    const gateway = await docker.inspectPlainContainer(GATEWAY_CONTAINER);
    if (gateway === null) {
      throw new Error("The gateway went away as soon as it was made.");
    }
    const exported = [...new Set(exports.map(({ project }) => project))];
    await settleGatewayNetworks(
      docker,
      gateway,
      exported.flatMap((project) => networks.get(project) ?? []),
    );

    const children = await childNames(docker);
    const kept = new Set<string>();
    for (const { id, project, address, names: asked } of standIns) {
      // What means a stack's child here goes on meaning that one.
      const names = asked.filter((name) => !children.has(`${project}/${name}`));
      const name = standInContainer(id);
      kept.add(name);
      const own = networks.get(project);
      const subnet = own?.subnets?.[0];
      if (own === undefined || subnet === undefined) {
        throw new Error(`The network of ${project} has no addresses.`);
      }
      const madeFrom = digest(image, own.id, subnet, project, address, names);
      if (!isAsMade(await docker.inspectPlainContainer(name), madeFrom)) {
        await makeStandIn(docker, { image, id, project, address, names, subnet, madeFrom });
      }
    }
    await this.discardOthers((await listOwn(docker)).standIns, kept);
  }

  private async discardOthers(found: readonly string[], kept: ReadonlySet<string>): Promise<void> {
    for (const name of found) {
      if (!kept.has(name)) {
        await discard(this.deps.docker, name);
      }
    }
  }

  /** Leaves nothing behind on a server that has nothing to say to any other: no open port, no key. */
  private async takeDown(): Promise<void> {
    const { docker } = this.deps;
    const { gateways, standIns } = await listOwn(docker);
    await this.discardOthers([...standIns, ...gateways], new Set());
    await removeConfig(this.deps);
    if ((await docker.inspectNetwork(LOCAL_NETWORK)) !== null) {
      await docker.removeNetwork(LOCAL_NETWORK);
    }
  }

  /** How it goes here, asked of the gateway itself. */
  async read(): Promise<LinkNetworkState> {
    const network = this.wanted();
    if (network === null) {
      return { state: "off", problem: null, seen: [] };
    }
    if (this.problem !== null) {
      return { state: "failed", problem: this.problem, seen: [] };
    }
    const gateway = await this.deps.docker.inspectPlainContainer(GATEWAY_CONTAINER);
    if (gateway?.state !== "running") {
      return { state: "starting", problem: null, seen: [] };
    }
    const { output } = await runInContainer(this.deps, GATEWAY_CONTAINER, {
      command: ["/bin/sh", "-c", STATUS_PROGRAM],
      containerId: gateway.id,
    });
    const { problem, seen } = readStatus(output, network.peers);
    if (problem !== null) {
      return { state: "failed", problem, seen };
    }
    const isNew =
      gateway.startedAt !== null && this.deps.now() - Date.parse(gateway.startedAt) < FIRST_CONTACT_MS;
    const isLooking = seen.length < network.peers.length;
    return { state: isNew && isLooking ? "starting" : "up", problem, seen };
  }
}

const networks = new WeakMap<AppDeps, PrivateNetwork>();

export function privateNetworkOf(deps: AppDeps): PrivateNetwork {
  const known = networks.get(deps) ?? new PrivateNetwork(deps);
  networks.set(deps, known);
  return known;
}
