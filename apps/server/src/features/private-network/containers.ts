import { createHash } from "node:crypto";
import { PROXY_ROLE_LABEL as ROLE_LABEL } from "../../bootstrap/proxy-container";
import {
  type DockerDriver,
  DockerDriverError,
  type NetworkInfo,
  type PlainContainerInfo,
} from "../../core/docker";
import { projectNetworkName } from "../services/compile/names";
import {
  GATEWAY_ADDRESS,
  GATEWAY_CONTAINER,
  GATEWAY_ROLE,
  LOCAL_NETWORK,
  LOCAL_RANGE,
  LOCAL_SUBNET,
  MADE_FROM_LABEL,
  OWN_LABELS,
  PROGRAMS_LABEL,
  STAND_IN_LABEL,
  STAND_IN_ROLE,
  standInContainer,
} from "./names";
import { CONFIG_FOLDER, GATEWAY_PROGRAM, MET_FOLDER, STAND_IN_PROGRAM } from "./programs";

const PROJECT_LABEL = "opsifier.project";
/** Neither holds anything worth waiting for. */
const STOP_SECONDS = 1;
/**
 * Allowed to change its own network, and nothing else that a container may usually do. Names no network of
 * its own knows go nowhere: nobody outside has to hear, over and over, which services this server runs.
 */
const SHUT_IN = {
  confined: { capabilities: ["NET_ADMIN"], sysctls: { "net.ipv4.ip_forward": "1" } },
  nameServers: ["127.0.0.1"],
};

export const digest = (...parts: unknown[]): string =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);

/**
 * What the two run, and how. They are only made again when this changes, not with each version of Opsifier:
 * an app keeps its connections open through a stand-in, and the kernel would have it wait for minutes on
 * those that led to one that is gone. The number is for what else changes about how they are made.
 */
const PROGRAMS = digest(1, SHUT_IN, GATEWAY_PROGRAM, STAND_IN_PROGRAM);

/** The image a container runs from, when another like it can come from the same. Docker keeps it until then. */
export const imageToKeep = (container: PlainContainerInfo | null): string | null =>
  container?.state === "running" && container.labels[PROGRAMS_LABEL] === PROGRAMS ? container.image : null;

/** Also when somebody else is taking it away at this very moment. */
const isGone = (error: unknown) =>
  error instanceof DockerDriverError &&
  (error.statusCode === 404 ||
    (error.statusCode === 409 && /already in progress|marked for removal/i.test(error.message)));

/** Takes one away, whatever it is doing. */
export async function discard(docker: DockerDriver, nameOrId: string): Promise<void> {
  try {
    await docker.stopContainer(nameOrId, { timeoutSeconds: 0 });
  } catch (error) {
    if (isGone(error)) {
      return;
    }
  }
  await docker.removeContainer(nameOrId).catch((error: unknown) => {
    if (!isGone(error)) {
      throw error;
    }
  });
}

/** What this server has of the private network, by what each is there for. */
export async function listOwn(docker: DockerDriver): Promise<{ gateways: string[]; standIns: string[] }> {
  const own = (await docker.listContainers({ size: false })).filter(
    ({ labels }) => labels[ROLE_LABEL] === GATEWAY_ROLE || labels[ROLE_LABEL] === STAND_IN_ROLE,
  );
  const named = (role: string) =>
    own.filter(({ labels }) => labels[ROLE_LABEL] === role).map(({ name }) => name);
  return { gateways: named(GATEWAY_ROLE), standIns: named(STAND_IN_ROLE) };
}

/**
 * The short names the children of this server's stacks have among their project, as `project/child`: Docker
 * Compose gives each its own on every network it joins. Docker tells no capital from a small letter.
 */
export const childNames = async (docker: DockerDriver): Promise<ReadonlySet<string>> =>
  new Set(
    (await docker.listComposeContainers()).map(
      ({ child, labels }) => `${labels?.[PROJECT_LABEL]}/${child.toLowerCase()}`,
    ),
  );

/** The network of this server that only the gateway and the stand-ins are on. It leads nowhere else. */
export async function ensureLocalNetwork(docker: DockerDriver): Promise<NetworkInfo> {
  return (
    (await docker.inspectNetwork(LOCAL_NETWORK)) ??
    (await docker.createNetwork({
      name: LOCAL_NETWORK,
      driver: "overlay",
      attachable: true,
      internal: true,
      addresses: { subnet: LOCAL_SUBNET, range: LOCAL_RANGE },
      labels: OWN_LABELS,
    }))
  );
}

/**
 * Makes one under its name. What had that name stays until the new one is ready, then goes just before the
 * new one starts: the two can't hold the same address or the same port.
 */
async function replace(docker: DockerDriver, name: string, make: () => Promise<string>): Promise<void> {
  const previous = `${name}-previous`;
  await discard(docker, previous);
  const existing = await docker.inspectPlainContainer(name);
  if (existing !== null) {
    await docker.renameContainer(name, previous);
  }
  let made: string;
  try {
    made = await make();
  } catch (error) {
    if (existing !== null) {
      await docker.renameContainer(previous, name);
    }
    throw error;
  }
  await discard(docker, previous);
  try {
    await docker.startContainer(made);
  } catch (error) {
    await discard(docker, made).catch(() => undefined);
    throw error;
  }
}

export interface GatewaySpec {
  image: string;
  port: number;
  /** The folder its files are in, on the server, and the one it may write to. */
  folder: string;
  metFolder: string;
  /** Names what it is made from: another one means it has to be made again. */
  madeFrom: string;
}

export async function makeGateway(docker: DockerDriver, spec: GatewaySpec): Promise<void> {
  await replace(docker, GATEWAY_CONTAINER, async () => {
    const id = await docker.createPlainContainer({
      name: GATEWAY_CONTAINER,
      image: spec.image,
      env: [],
      labels: {
        ...OWN_LABELS,
        [ROLE_LABEL]: GATEWAY_ROLE,
        [PROGRAMS_LABEL]: PROGRAMS,
        [MADE_FROM_LABEL]: spec.madeFrom,
      },
      binds: [
        { source: spec.folder, target: CONFIG_FOLDER, readOnly: true },
        { source: spec.metFolder, target: MET_FOLDER },
      ],
      ports: [],
      udpPorts: [spec.port],
      networks: [],
      stopTimeoutSeconds: STOP_SECONDS,
      command: ["/bin/sh", "-c", GATEWAY_PROGRAM],
      ...SHUT_IN,
    });
    try {
      await docker.connectNetwork(LOCAL_NETWORK, id, { address: GATEWAY_ADDRESS });
    } catch (error) {
      await discard(docker, id).catch(() => undefined);
      throw error;
    }
    return id;
  });
}

export interface StandInSpec {
  image: string;
  /** The service it stands for. */
  id: string;
  project: string;
  /** That service's address among the servers. */
  address: string;
  names: readonly string[];
  /** The addresses of the project's network on this server. */
  subnet: string;
  madeFrom: string;
}

export async function makeStandIn(docker: DockerDriver, spec: StandInSpec): Promise<void> {
  const name = standInContainer(spec.id);
  await replace(docker, name, async () => {
    const id = await docker.createPlainContainer({
      name,
      image: spec.image,
      env: [`TARGET=${spec.address}`, `PROJECT=${spec.subnet}`],
      labels: {
        ...OWN_LABELS,
        [ROLE_LABEL]: STAND_IN_ROLE,
        [PROJECT_LABEL]: spec.project,
        [STAND_IN_LABEL]: spec.id,
        [PROGRAMS_LABEL]: PROGRAMS,
        [MADE_FROM_LABEL]: spec.madeFrom,
      },
      binds: [],
      ports: [],
      networks: [],
      stopTimeoutSeconds: STOP_SECONDS,
      command: ["/bin/sh", "-c", STAND_IN_PROGRAM],
      ...SHUT_IN,
    });
    try {
      await docker.connectNetwork(LOCAL_NETWORK, id);
      await docker.connectNetwork(projectNetworkName(spec.project), id, { aliases: spec.names });
    } catch (error) {
      await discard(docker, id).catch(() => undefined);
      throw error;
    }
    return id;
  });
}

/** Whether a container is there as it was made, and at work. */
export const isAsMade = (container: PlainContainerInfo | null, madeFrom: string): boolean =>
  imageToKeep(container) !== null && container?.labels[MADE_FROM_LABEL] === madeFrom;

/** The gateway has to be on the network of each project whose services others call, and on no other. */
export async function settleGatewayNetworks(
  docker: DockerDriver,
  gateway: PlainContainerInfo,
  wanted: readonly NetworkInfo[],
): Promise<void> {
  const isProject = ({ name }: { name: string }) => name.startsWith("opsifier-");
  for (const network of wanted) {
    if (!gateway.networks.some(({ id }) => id === network.id)) {
      await docker.connectNetwork(network.id, gateway.id);
    }
  }
  for (const network of gateway.networks.filter(isProject)) {
    if (!wanted.some(({ id }) => id === network.id)) {
      await docker.disconnectNetwork(network.id, gateway.id).catch((error: unknown) => {
        if (!isGone(error)) {
          throw error;
        }
      });
    }
  }
}

/** Takes everything of the private network off a project's network, which has to come before removing it. */
export async function leaveProjectNetwork(docker: DockerDriver, project: string): Promise<void> {
  const own = (await docker.listContainers({ size: false })).filter(
    ({ labels }) => labels[ROLE_LABEL] === STAND_IN_ROLE && labels[PROJECT_LABEL] === project,
  );
  for (const { name } of own) {
    await discard(docker, name);
  }
  const gateway = await docker.inspectPlainContainer(GATEWAY_CONTAINER);
  const network = gateway?.networks.find(({ name }) => name === projectNetworkName(project));
  if (gateway !== null && network !== undefined) {
    await docker.disconnectNetwork(network.id, gateway.id);
  }
}
