import { setTimeout as sleep } from "node:timers/promises";
import { isDatabaseEngine } from "@opsifier/contract";
import {
  connectProxyNow,
  disconnectProxyNow,
  LEGACY_PROXY_SERVICE,
  PROXY_CONTAINER,
  serializeProxyChange,
} from "../../bootstrap/proxy-container";
import type { AppDeps } from "../../core/context";
import { type DockerDriver, DockerDriverError, type NetworkInfo, type ServiceInfo } from "../../core/docker";
import { conflict } from "../../core/errors";
import { leaveProjectNetwork } from "../private-network/containers";
import { projectNetworkName, projectProxyNetworkName, SHARED_NETWORK } from "../services/compile";
import { closedNetworkRefusal, type NetworkOwner } from "./closed-network";
import { findProject, listProjects } from "./repo";

/**
 * The Swarm service earlier versions ran Traefik as. The panel moves it to a plain container when it
 * starts; until that has worked, it changes the service's networks as before.
 */
export const PROXY_SERVICE = LEGACY_PROXY_SERVICE;

/** Said by every refusal at a project's boundary, because it is the part someone can act on. */
export const SUPPORTED_WAY =
  "To use a database from another project, publish its port on its Expose tab and connect through the server's address, or run both in one project.";

export const foreignNetworkRefusal = (network: string) =>
  conflict(
    "compose_foreign_network",
    `This stack uses ${network}, a network its project does not own: a project only joins its own, so that one project can't reach into another. Remove it from the file. ${SUPPORTED_WAY}`,
  );

/** Docker never closes a network it made open: nothing of a closed project goes on one that leads out. */
function held(network: NetworkInfo, { name, closedNetwork }: NetworkOwner): NetworkInfo {
  if (closedNetwork && network.internal !== true) {
    throw closedNetworkRefusal(
      name,
      `${network.name} leads out of the server, so nothing starts on it. Remove that network from Docker, then deploy again.`,
    );
  }
  return network;
}

async function ensureNetwork(
  docker: DockerDriver,
  name: string,
  project: NetworkOwner,
): Promise<NetworkInfo> {
  const existing = await docker.inspectNetwork(name);
  if (existing !== null) {
    return held(existing, project);
  }
  try {
    return await docker.createNetwork({
      name,
      driver: "overlay",
      attachable: true,
      labels: { "opsifier.project": project.name },
      ...(project.closedNetwork ? { internal: true } : {}),
    });
  } catch (error) {
    // Two deploys can race to create it. Whichever loses just uses the winner's network.
    const again =
      error instanceof DockerDriverError && error.statusCode === 409
        ? await docker.inspectNetwork(name)
        : null;
    if (again === null) {
      throw error;
    }
    return held(again, project);
  }
}

/** The project's network: what its services talk to each other over, and all a database ever joins. */
export const ensureProjectNetwork = (docker: DockerDriver, project: NetworkOwner): Promise<NetworkInfo> =>
  ensureNetwork(docker, projectNetworkName(project.name), project);

/** The network the proxy reaches the project's routed workloads on, and holds nothing else. */
export const ensureProxyNetwork = (docker: DockerDriver, project: NetworkOwner): Promise<NetworkInfo> =>
  ensureNetwork(docker, projectProxyNetworkName(project.name), project);

type ProxyNetworks = NonNullable<ServiceInfo["spec"]["TaskTemplate"]["Networks"]>;

const attachments = (service: ServiceInfo): ProxyNetworks => service.spec.TaskTemplate.Networks ?? [];

/** Docker reports attachments by ID, while a spec may name the network: either can match. */
const isAttachedTo = (attachment: ProxyNetworks[number], network: Pick<NetworkInfo, "id" | "name">) =>
  attachment.Target === network.id || attachment.Target === network.name;

/**
 * Rewrites the network list of a proxy still run as a Swarm service, and updates the service only if it
 * changed, which restarts it. Attachments to networks that no longer exist are dropped first, because
 * Docker refuses any update that keeps one. Call it inside `serializeProxyChange`.
 */
async function changeProxyServiceNetworks(
  docker: DockerDriver,
  change: (attached: ProxyNetworks) => ProxyNetworks,
): Promise<void> {
  const proxy = await docker.inspectService(PROXY_SERVICE);
  if (proxy === null) {
    return;
  }
  const existing = await docker.listNetworks();
  const current = attachments(proxy);
  const live = current.filter((attachment) => existing.some((network) => isAttachedTo(attachment, network)));
  const next = change(live);
  const unchanged =
    next.length === current.length &&
    next.every((attachment, index) => attachment.Target === current[index]?.Target);
  if (!unchanged) {
    await docker.updateService(PROXY_SERVICE, {
      ...proxy.spec,
      TaskTemplate: { ...proxy.spec.TaskTemplate, Networks: next },
    });
  }
}

/**
 * Puts the proxy on these networks unless it is already on them or is not installed. Its container joins
 * them while it runs, which no site notices; a proxy still run as a Swarm service is restarted, once for
 * them all.
 */
export function joinProxyToNetworks(
  docker: DockerDriver,
  networks: readonly NetworkInfo[],
  log: (line: string) => void,
): Promise<void> {
  return serializeProxyChange(docker, async () => {
    if (await connectProxyNow(docker, networks, log)) {
      return;
    }
    await changeProxyServiceNetworks(docker, (attached) => {
      const missing = networks.filter(
        (network) => !attached.some((attachment) => isAttachedTo(attachment, network)),
      );
      for (const { name } of missing) {
        log(`Connecting the proxy to ${name}`);
      }
      return missing.length === 0 ? attached : [...attached, ...missing.map(({ id }) => ({ Target: id }))];
    });
  });
}

/** Takes the proxy off these networks, which has to come before removing them. */
function detachProxyFromNetworks(
  docker: DockerDriver,
  networks: readonly NetworkInfo[],
  log: (line: string) => void,
): Promise<void> {
  return serializeProxyChange(docker, async () => {
    if (await disconnectProxyNow(docker, networks, log)) {
      return;
    }
    await changeProxyServiceNetworks(docker, (attached) =>
      attached.filter((attachment) => {
        const network = networks.find((candidate) => isAttachedTo(attachment, candidate));
        if (network !== undefined) {
          log(`Disconnecting the proxy from ${network.name}`);
        }
        return network === undefined;
      }),
    );
  });
}

/**
 * Both networks of a project, with the proxy on the one that is meant for it. Every other project's
 * proxy network comes along: it costs the proxy's container nothing, and a proxy still run as a Swarm
 * service restarts once for them all, at its first deployment, rather than once per project.
 */
export async function prepareRoutedNetworks(
  deps: Pick<AppDeps, "docker" | "db">,
  projectName: string,
  log: (line: string) => void,
): Promise<void> {
  const { docker } = deps;
  const project = findProject(deps.db, projectName);
  if (project === undefined) {
    // A network made for it now could be an open one, for a project that is closed.
    throw new Error(`${projectName} is not there any more.`);
  }
  await ensureProjectNetwork(docker, project);
  const own = await ensureProxyNetwork(docker, project);
  const known = await docker.listNetworks();
  const others = await Promise.all(
    listProjects(deps.db)
      .filter(({ name }) => name !== projectName)
      .map((other) => {
        const existing = known.find((network) => network.name === projectProxyNetworkName(other.name));
        // Another project's network is no reason to fail this deployment: its own will see to it.
        return existing ?? ensureProxyNetwork(docker, other).catch(() => null);
      }),
  );
  await joinProxyToNetworks(docker, [own, ...others.filter((network) => network !== null)], log);
}

/**
 * The projects' proxy networks its container is not on. A restart of the proxy takes it off those where
 * nothing runs, so a panel that stopped halfway through one leaves some behind.
 */
export async function networksWithoutProxy(deps: Pick<AppDeps, "docker" | "db">): Promise<NetworkInfo[]> {
  const proxy = await deps.docker.inspectPlainContainer(PROXY_CONTAINER);
  if (proxy === null) {
    return [];
  }
  const names = new Set(listProjects(deps.db).map(({ name }) => projectProxyNetworkName(name)));
  const joined = new Set(proxy.networks.map(({ name }) => name));
  return (await deps.docker.listNetworks()).filter(({ name }) => names.has(name) && !joined.has(name));
}

/** Whether this service still sits on the network databases used to share with the panel. */
export async function isOnSharedNetwork(docker: DockerDriver, service: ServiceInfo): Promise<boolean> {
  const shared = await docker.inspectNetwork(SHARED_NETWORK);
  return shared !== null && attachments(service).some((attachment) => isAttachedTo(attachment, shared));
}

/**
 * Anything of this project the proxy may route to that it could only reach over the project's own
 * network. A workload deployed before the proxy had a network of its own stays like that until its
 * next deployment, and Swarm gives a service no new network without replacing its tasks.
 */
async function hasWorkloadOutOfProxyReach(
  docker: DockerDriver,
  project: string,
  network: NetworkInfo,
  proxyNetwork: NetworkInfo | null,
): Promise<boolean> {
  const services = await docker.listServices();
  const stranded = services.some((service) => {
    const labels = service.spec.Labels ?? {};
    return (
      labels["opsifier.project"] === project &&
      !isDatabaseEngine(labels["opsifier.type"] ?? "") &&
      attachments(service).some((attachment) => isAttachedTo(attachment, network)) &&
      !(
        proxyNetwork !== null &&
        attachments(service).some((attachment) => isAttachedTo(attachment, proxyNetwork))
      )
    );
  });
  if (stranded) {
    return true;
  }
  const containers = await docker.listComposeContainers();
  return containers.some(
    (container) =>
      container.project.split("_", 1)[0] === project &&
      container.networks?.includes(network.name) === true &&
      !(proxyNetwork !== null && container.networks.includes(proxyNetwork.name)),
  );
}

/**
 * Takes the proxy off a project's own network once nothing there needs it, which is what makes the
 * two networks really separate. Until then a project deployed before the proxy had a network of its
 * own keeps working as it did. New projects never have the proxy on that network to begin with.
 */
export async function releaseProxyFromProjectNetwork(
  docker: DockerDriver,
  project: string,
  log: (line: string) => void,
): Promise<void> {
  try {
    const network = await docker.inspectNetwork(projectNetworkName(project));
    if (network === null) {
      return;
    }
    const proxyNetwork = await docker.inspectNetwork(projectProxyNetworkName(project));
    if (!(await hasWorkloadOutOfProxyReach(docker, project, network, proxyNetwork))) {
      await detachProxyFromNetworks(docker, [network], log);
    }
  } catch (error) {
    // The workload it was checked for is deployed, and the next deployment looks again.
    log(`Could not settle the proxy's networks: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Keeps trying until the rollout timeout runs out, because Docker refuses while tasks are still
 * shutting down on the network, then waits until it has really gone.
 */
async function removeNetworkWhenFree(
  deps: Pick<AppDeps, "docker" | "rollout">,
  name: string,
  signal?: AbortSignal,
): Promise<void> {
  const deadline = performance.now() + deps.rollout.timeoutMs;
  for (;;) {
    signal?.throwIfAborted();
    try {
      await deps.docker.removeNetwork(name);
      break;
    } catch (error) {
      if (!(error instanceof DockerDriverError) || performance.now() >= deadline) {
        throw error;
      }
    }
    await sleep(deps.rollout.pollMs, undefined, { signal });
  }
  // Docker goes on describing a network for a few seconds after deleting it. A new project of the
  // same name would take that for its own network and then fail, when the deployment finds it isn't.
  while ((await deps.docker.inspectNetwork(name)) !== null && performance.now() < deadline) {
    signal?.throwIfAborted();
    await sleep(deps.rollout.pollMs, undefined, { signal });
  }
}

/** Takes what the panel put on the project's networks off them, the proxy first, and removes them. */
export async function removeProjectNetwork(
  deps: Pick<AppDeps, "docker" | "rollout">,
  project: string,
  log: (line: string) => void,
  signal?: AbortSignal,
): Promise<void> {
  const found = await Promise.all(
    [projectNetworkName(project), projectProxyNetworkName(project)].map((name) =>
      deps.docker.inspectNetwork(name),
    ),
  );
  const networks = found.filter((network): network is NetworkInfo => network !== null);
  if (networks.length === 0) {
    return;
  }
  await detachProxyFromNetworks(deps.docker, networks, log);
  await leaveProjectNetwork(deps.docker, project);
  for (const { name } of networks) {
    await removeNetworkWhenFree(deps, name, signal);
  }
}
