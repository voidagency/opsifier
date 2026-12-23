import { chmodSync, chownSync, existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  type JoinHello,
  type JoinStatus,
  joinHelloAnswer,
  joinReady,
  joinStatus,
  type NodeProblem,
  type NodeProblemCode,
} from "@opsifier/contract";
import { z } from "zod";
import { openDatabase } from "../core/db";
import { keysFile } from "../core/link";
import { LINK_PREFIX, linkInfo } from "../core/link/protocol";
import { LinkClient } from "../features/nodes/client";
import { JoinClient, JoinFailure } from "../features/nodes/join-client";
import { parseJoinAddress } from "../features/nodes/signing";
import { authorizedKeyLine } from "../features/nodes/ssh";
import { heldState } from "../features/nodes/state";
import { panelHasAccounts } from "./address";
import { runSetup, type SetupDeps, SetupError, type SetupOptions } from "./setup";

export interface JoinOptions extends Omit<SetupOptions, "link"> {
  /** What the panel's command says after `--join`. It holds the one-time code, so it is never printed. */
  address: string;
  /** Where this server's SSH listens, and the identities it has. Only `install.sh` can see them. */
  sshPort: number;
  hostKeys: readonly string[];
  /** This server's own addresses, for a panel that can't use the one its request comes from. */
  addresses: readonly string[];
}

export interface JoinTiming {
  pollMs: number;
  /** How long the engine may take to answer once its container runs. */
  engineMs: number;
  /** How long the panel may take to come through: it tries several addresses, one after the other. */
  connectMs: number;
}

const DEFAULT_TIMING: JoinTiming = { pollMs: 2000, engineMs: 2 * 60_000, connectMs: 3 * 60_000 };

export interface JoinDeps extends SetupDeps {
  databaseFile: string;
  /** The socket the engine answers on, in the folder `install.sh` made for the panel's account. */
  socket: string;
  version: string;
  joinTiming?: Partial<JoinTiming>;
}

export interface JoinResult {
  node: string;
  panel: string;
  state: JoinStatus["state"];
  problem: NodeProblem | null;
}

/** What a node keeps, on a server that is one or that got a node's backup back. */
export function hasNodeData(databaseFile: string): boolean {
  if (!existsSync(databaseFile)) {
    return false;
  }
  const handle = openDatabase(databaseFile, null);
  try {
    return heldState(handle.db) !== null;
  } finally {
    handle.close();
  }
}

/** A panel with accounts of its own. A node has accounts too, but they are copies of its panel's. */
export const runsAPanel = (databaseFile: string): boolean =>
  existsSync(databaseFile) && panelHasAccounts(databaseFile) && !hasNodeData(databaseFile);

/** Lets the panel's key in, for the engine's socket and nothing else. The folder says whose group reads it. */
function authorize(socket: string, publicKey: string): void {
  const file = keysFile(socket);
  mkdirSync(dirname(file), { recursive: true, mode: 0o750 });
  writeFileSync(file, `${authorizedKeyLine(publicKey, socket)}\n`, { mode: 0o640 });
  chmodSync(file, 0o640);
  chownSync(file, process.getuid?.() ?? 0, statSync(dirname(socket)).gid);
}

async function waitForEngine(nodeId: string, deps: JoinDeps, timing: JoinTiming): Promise<void> {
  const client = new LinkClient(deps.socket);
  const deadline = Date.now() + timing.engineMs;
  try {
    for (;;) {
      const info = await client
        .json(linkInfo, { path: `${LINK_PREFIX}/info`, timeoutMs: 10_000 })
        .catch((error: Error) => error);
      if (!(info instanceof Error) && info.node === nodeId) {
        return;
      }
      if (Date.now() >= deadline) {
        const said = info instanceof Error ? info.message : "it still answers as another node";
        throw new SetupError(`This server's engine did not start in time: ${said}`);
      }
      await sleep(timing.pollMs);
    }
  } finally {
    client.close();
  }
}

/**
 * Makes this server a node of the panel the command came from: lets that panel's key in, sets the engine
 * up, says how this server is reached, and waits until the panel is through.
 */
export async function runJoin(options: JoinOptions, deps: JoinDeps): Promise<JoinResult> {
  const { address, sshPort, hostKeys, addresses, ...setup } = options;
  const parsed = parseJoinAddress(address);
  if (parsed === null) {
    throw new SetupError("This is not an address a panel gives after --join. Copy the whole command again.");
  }
  if (runsAPanel(deps.databaseFile)) {
    throw new SetupError(
      "This server already runs a panel with accounts of its own, so it can't become a node: they would be replaced. Nothing has been changed.",
    );
  }
  const ready = joinReady.safeParse({ port: sshPort, hostKeys, addresses });
  if (!ready.success) {
    throw new SetupError("This server's SSH port or identities could not be read. Nothing has been changed.");
  }
  const { panel, code } = parsed;
  const client = new JoinClient(panel, code);
  const timing = { ...DEFAULT_TIMING, ...deps.joinTiming };
  try {
    // From here on the command is this server's: the panel refuses any other that comes with it.
    const mine: JoinHello = { hostKeys: ready.data.hostKeys };
    const hello = await client.ask("hello", joinHelloAnswer, mine);
    deps.log(`Joining ${panel} as ${hello.node.name}`);
    if (hello.version !== deps.version) {
      deps.log(`The panel runs ${hello.version} and this server gets ${deps.version}.`);
    }
    authorize(deps.socket, hello.publicKey);
    await runSetup({ ...setup, link: { socket: deps.socket, nodeId: hello.node.id } }, deps);
    await waitForEngine(hello.node.id, deps, timing);

    await client.ask("ready", z.object({ accepted: z.literal(true) }), ready.data);
    deps.log("Waiting for the panel to connect");
    return { node: hello.node.name, panel, ...(await waitForPanel(client, timing)) };
  } catch (error) {
    throw error instanceof JoinFailure ? new SetupError(error.message) : error;
  }
}

async function waitForPanel(client: JoinClient, timing: JoinTiming): Promise<JoinStatus> {
  const deadline = Date.now() + timing.connectMs;
  for (;;) {
    const status = await client.ask("status", joinStatus).catch((error: unknown) => {
      // The panel answered a moment ago, and it may be restarting: only its own refusal ends this.
      if (error instanceof JoinFailure && error.code === null && Date.now() < deadline) {
        return null;
      }
      throw error;
    });
    if (status !== null && (status.state !== "pending" || Date.now() >= deadline)) {
      return status;
    }
    await sleep(timing.pollMs);
  }
}

const ADVICE: Record<NodeProblemCode, (port: number) => string> = {
  command_expired: () => "The command has expired. Get a new one on the panel, under Settings, Nodes.",
  no_answer: (port) =>
    `The panel gets no answer on this server's SSH port, ${port}. Let the panel's address through the firewall, or set the address and port it should use under Settings, Nodes.`,
  identity_changed: () =>
    "Another server answers at the address the panel tries. Set this server's address under Settings, Nodes.",
  key_refused: () =>
    "This server's SSH refused the panel's key. Its log says why: journalctl -u ssh. A rule such as DenyUsers or DenyGroups keeps the account opsifier-link out.",
  engine_silent: () =>
    "The panel gets in and this server's engine does not answer. Its log says why: docker service logs opsifier.",
  wrong_engine: () =>
    "The panel reached another node than this one. Check its address under Settings, Nodes.",
  ssh_failed: () => "The panel could not start its SSH connection. The reason is under Settings, Nodes.",
};

/** What to tell whoever ran the command. The panel goes on trying by itself unless a person has to look. */
export function describeJoin(result: JoinResult, sshPort: number): string[] {
  const { node, panel, state, problem } = result;
  if (state === "connected") {
    return [
      `${node} is connected to ${panel}.`,
      "Its services are created and followed from that panel. This server has no interface of its own.",
    ];
  }
  return [
    `Opsifier runs on this server, but ${panel} is not connected to it yet.`,
    ...(problem === null ? [] : [ADVICE[problem.code](sshPort)]),
    ...(problem?.detail == null ? [] : [`What the panel saw: ${problem.detail}`]),
    ...(state === "failed"
      ? []
      : ["The panel keeps trying: once that is settled, nothing has to be run again here."]),
  ];
}
