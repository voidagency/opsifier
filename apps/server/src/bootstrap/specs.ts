import { dirname } from "node:path";
import type { PlainContainerSpec, SwarmServiceSpec } from "../core/docker";
import type { AddressChallenge } from "../features/opsifier-address/proxy-env";
import { renderProxyEnv } from "../features/server/proxy";
import { SHARED_NETWORK } from "../features/services/compile/names";
import { PROXY_CONTAINER, PROXY_ROLE_LABEL, PROXY_STOP_SECONDS } from "./proxy-container";

export const PANEL_SWARM_SERVICE = "opsifier";
export const PROXY_SWARM_SERVICE = "opsifier-traefik";
export const PROXY_IMAGE = "traefik:3";
export const PANEL_PORT = 3000;
export const HTTP_PORT = 80;
export const HTTPS_PORT = 443;
export { SHARED_NETWORK };

/** Marks what `setup` created, so it can tell our services from someone else's of the same name. */
export const MANAGED_LABEL = "opsifier.managed";
export const MANAGED_LABELS = { [MANAGED_LABEL]: "true" };

const SECOND = 1_000_000_000;
const SOCKET = "/var/run/docker.sock";

/** Stop-first: a replica publishes its host ports, so the next task cannot start until it has gone. */
const STOP_FIRST = { Parallelism: 1, Delay: 0, Order: "stop-first", MaxFailureRatio: 0 };

/** How long after a new panel task is running Swarm still counts a crash against the update. */
export const PANEL_UPDATE_MONITOR_SECONDS = 30;

/**
 * The way back from a panel that fails to start: nothing of ours is running by then, so it has to be
 * the daemon that rolls the service back. Never a rollback of a rollback, which would flap for ever.
 */
export const PANEL_UPDATE_CONFIG = {
  ...STOP_FIRST,
  FailureAction: "rollback",
  Monitor: PANEL_UPDATE_MONITOR_SECONDS * SECOND,
};
export const PANEL_ROLLBACK_CONFIG = {
  ...STOP_FIRST,
  FailureAction: "pause",
  Monitor: PANEL_UPDATE_MONITOR_SECONDS * SECOND,
};

export interface ServiceInputs {
  /** The panel's data directory, the same path inside and outside the containers. */
  dataDir: string;
  image: string;
  networkId: string;
}

const hostPort = (port: number) => ({
  Protocol: "tcp" as const,
  TargetPort: port,
  PublishedPort: port,
  PublishMode: "host" as const,
});

const MANAGER_ONLY = { Constraints: ["node.role==manager"] };
const ALWAYS_RESTART = { Condition: "any" as const, Delay: 5 * SECOND };

export interface ProxyInputs extends ServiceInputs {
  /** The server's address, when it has one, for the wildcard certificate. */
  addressChallenge?: AddressChallenge | null;
  /** A node's proxy also takes in the visitors its panel passes on. */
  node?: boolean;
}

/**
 * Traefik with no configuration of its own, as a plain container: its routes are the files the panel
 * writes. It starts on the shared network, where it reaches the panel, and joins each project's own.
 */
export function proxyContainerSpec(input: ProxyInputs): PlainContainerSpec {
  const directory = `${input.dataDir}/traefik`;
  return {
    name: PROXY_CONTAINER,
    image: input.image,
    env: renderProxyEnv({
      directory,
      email: null,
      trustAll: false,
      entries: [],
      userEnv: "",
      addressChallenge: input.addressChallenge,
      node: input.node,
    }),
    labels: { ...MANAGED_LABELS, [PROXY_ROLE_LABEL]: "proxy" },
    binds: [{ source: directory, target: directory }],
    ports: [HTTP_PORT, HTTPS_PORT],
    networks: [input.networkId],
    stopTimeoutSeconds: PROXY_STOP_SECONDS,
  };
}

/** What setup needs of a proxy that is already there: its folder, its ports and these settings. */
export function convergeProxy(
  current: PlainContainerSpec,
  wanted: PlainContainerSpec,
  env: Record<string, string> | undefined,
): PlainContainerSpec {
  const merged =
    env === undefined ? current.env : (withEnv({ Image: current.image, Env: current.env }, env).Env ?? []);
  return {
    ...current,
    env: merged,
    labels: { ...current.labels, ...MANAGED_LABELS },
    binds: [
      ...current.binds,
      ...wanted.binds.filter(
        (bind) =>
          !current.binds.some(
            (existing) => existing.source === bind.source && existing.target === bind.target,
          ),
      ),
    ],
    ports: [...current.ports, ...wanted.ports.filter((port) => !current.ports.includes(port))],
  };
}

/** Traefik as the Swarm service of earlier versions. Only kept to describe servers set up by them. */
export function proxyServiceSpec(input: ProxyInputs): SwarmServiceSpec {
  const directory = `${input.dataDir}/traefik`;
  return {
    Name: PROXY_SWARM_SERVICE,
    Labels: MANAGED_LABELS,
    TaskTemplate: {
      ContainerSpec: {
        Image: input.image,
        Env: renderProxyEnv({
          directory,
          email: null,
          trustAll: false,
          entries: [],
          userEnv: "",
          addressChallenge: input.addressChallenge,
        }),
        Mounts: [{ Type: "bind", Source: directory, Target: directory }],
      },
      Placement: MANAGER_ONLY,
      RestartPolicy: ALWAYS_RESTART,
      Networks: [{ Target: input.networkId }],
    },
    Mode: { Replicated: { Replicas: 1 } },
    UpdateConfig: { ...STOP_FIRST, FailureAction: "pause" },
    RollbackConfig: { ...STOP_FIRST, FailureAction: "pause" },
    EndpointSpec: { Ports: [hostPort(HTTP_PORT), hostPort(HTTPS_PORT)] },
  };
}

/** Set for a server that a panel elsewhere manages: where its engine answers that panel, and as which node. */
export interface NodeLink {
  socket: string;
  nodeId: string;
}

const LINK_SOCKET_ENV = "OPSIFIER_LINK_SOCKET";
const NODE_ID_ENV = "OPSIFIER_NODE_ID";

export interface PanelConfinement {
  /** Docker confines its containers with SELinux. The panel writes every service's files and drives Docker. */
  selinux?: boolean;
}

export interface PanelEnvironment {
  /** The overlay network's ranges, which is the only place Traefik's requests can come from. */
  trustedProxies: readonly string[];
  /** The address to show people, when it isn't the one Swarm advertises, as behind NAT. */
  serverIp?: string;
  /** Passed on when it was set, so the panel asks the same service `setup` did. */
  namesUrl?: string;
  link?: NodeLink | null;
}

export function panelEnv(environment: PanelEnvironment): Record<string, string> {
  return {
    OPSIFIER_TRUSTED_PROXIES: environment.trustedProxies.join(","),
    ...(environment.serverIp === undefined ? {} : { OPSIFIER_SERVER_IP: environment.serverIp }),
    ...(environment.namesUrl === undefined ? {} : { OPSIFIER_NAMES_URL: environment.namesUrl }),
    ...(environment.link == null
      ? {}
      : { [LINK_SOCKET_ENV]: environment.link.socket, [NODE_ID_ENV]: environment.link.nodeId }),
  };
}

const bind = (path: string) => ({ Type: "bind" as const, Source: path, Target: path });

/** Takes a container out of SELinux's confinement, as `--security-opt label=disable` does. */
const UNCONFINED = { SELinuxContext: { Disable: true } };

/** Without a limit, one message repeated for months is enough to fill the server's disk. */
const PANEL_LOGS = { Name: "json-file", Options: { "max-file": "3", "max-size": "10m" } };

/**
 * The panel itself. Its image already says everything else about how to run it. On a node the same image
 * is only an engine: it publishes no port and answers through a socket, in a folder the server's own SSH
 * gives access to.
 */
export function panelServiceSpec(
  input: ServiceInputs & PanelEnvironment & PanelConfinement,
): SwarmServiceSpec {
  return {
    Name: PANEL_SWARM_SERVICE,
    Labels: MANAGED_LABELS,
    TaskTemplate: {
      ContainerSpec: {
        Image: input.image,
        Env: Object.entries(panelEnv(input)).map(([key, value]) => `${key}=${value}`),
        Mounts: [
          bind(SOCKET),
          bind(input.dataDir),
          ...(input.link == null ? [] : [bind(dirname(input.link.socket))]),
        ],
        StopGracePeriod: 20 * SECOND,
        ...(input.selinux === true ? { Privileges: UNCONFINED } : {}),
      },
      Placement: MANAGER_ONLY,
      RestartPolicy: ALWAYS_RESTART,
      Networks: [{ Target: input.networkId }],
      LogDriver: PANEL_LOGS,
    },
    Mode: { Replicated: { Replicas: 1 } },
    UpdateConfig: PANEL_UPDATE_CONFIG,
    RollbackConfig: PANEL_ROLLBACK_CONFIG,
    EndpointSpec: { Ports: input.link == null ? [hostPort(PANEL_PORT)] : [] },
  };
}

const envOf = (spec: SwarmServiceSpec, name: string): string | undefined =>
  spec.TaskTemplate.ContainerSpec.Env?.find((entry) => entry.startsWith(`${name}=`))?.slice(name.length + 1);

/** Which node this service was set up as. Null for a panel. */
export function nodeLinkOf(spec: SwarmServiceSpec): NodeLink | null {
  const socket = envOf(spec, LINK_SOCKET_ENV);
  const nodeId = envOf(spec, NODE_ID_ENV);
  return socket === undefined || nodeId === undefined ? null : { socket, nodeId };
}

/**
 * Takes out of a service what only belongs to the other role: a panel's port from a node, the way in of
 * another panel from a panel. {@link converge} only ever adds, and leaves alone what it does not know.
 */
export function withRole(spec: SwarmServiceSpec, link: NodeLink | null): SwarmServiceSpec {
  const before = nodeLinkOf(spec);
  if (before === null && link === null) {
    return spec;
  }
  const container = spec.TaskTemplate.ContainerSpec;
  const folder = before === null ? null : dirname(before.socket);
  const kept = link === null ? null : dirname(link.socket);
  const ports = spec.EndpointSpec?.Ports;
  return {
    ...spec,
    TaskTemplate: {
      ...spec.TaskTemplate,
      ContainerSpec: {
        ...container,
        Env: (container.Env ?? []).filter(
          (entry) =>
            link !== null ||
            !(entry.startsWith(`${LINK_SOCKET_ENV}=`) || entry.startsWith(`${NODE_ID_ENV}=`)),
        ),
        Mounts: (container.Mounts ?? []).filter(({ Source }) => Source !== folder || Source === kept),
      },
    },
    EndpointSpec:
      link === null || ports === undefined
        ? spec.EndpointSpec
        : { ...spec.EndpointSpec, Ports: ports.filter((port) => port.PublishedPort !== PANEL_PORT) },
  };
}

type Container = SwarmServiceSpec["TaskTemplate"]["ContainerSpec"];
type EndpointPorts = NonNullable<NonNullable<SwarmServiceSpec["EndpointSpec"]>["Ports"]>;

function withEnv(container: Container, wanted: Record<string, string>): Container {
  const env = [...(container.Env ?? [])];
  for (const [key, value] of Object.entries(wanted)) {
    const entry = `${key}=${value}`;
    const index = env.findIndex((existing) => existing.startsWith(`${key}=`));
    if (index === -1) {
      env.push(entry);
    } else if (env[index] !== entry) {
      env[index] = entry;
    }
  }
  return { ...container, Env: env };
}

function withMounts(container: Container, wanted: NonNullable<Container["Mounts"]>): Container {
  const mounts = [...(container.Mounts ?? [])];
  for (const mount of wanted) {
    if (!mounts.some((existing) => existing.Source === mount.Source && existing.Target === mount.Target)) {
      mounts.push(mount);
    }
  }
  return { ...container, Mounts: mounts };
}

interface Privileges {
  SELinuxContext?: { Disable?: boolean } | null;
}

/** Docker adds fields of its own to what it reports back, so only the one setup sets is looked at. */
function withPrivileges(container: Container, wanted: Container): Container {
  const current = container.Privileges as Privileges | undefined;
  return (wanted.Privileges as Privileges | undefined)?.SELinuxContext?.Disable !== true ||
    current?.SELinuxContext?.Disable === true
    ? container
    : { ...container, Privileges: { ...current, ...UNCONFINED } };
}

function withPorts(existing: EndpointPorts, wanted: EndpointPorts): EndpointPorts {
  const ports = [...existing];
  for (const port of wanted) {
    if (!ports.some((candidate) => candidate.PublishedPort === port.PublishedPort)) {
      ports.push(port);
    }
  }
  return ports;
}

/** Docker leaves zeros out of what it reports back, so only the fields we set are compared. */
function sameConfig(actual: Record<string, unknown> | undefined, wanted: Record<string, unknown>): boolean {
  return (
    actual !== undefined &&
    Object.entries(wanted).every(([key, value]) => (actual[key] ?? (value === 0 ? 0 : undefined)) === value)
  );
}

export interface Convergence {
  /** Docker reports its attachments by ID, so a name in `wanted` also needs the ID that matches. */
  networkId: string;
  networkName: string;
  /** What this service must have set. Anything else on it is left alone. */
  env?: Record<string, string>;
}

/**
 * Brings an existing service up to what `setup` needs, keeping everything else on it: networks the
 * panel joined it to, settings people changed, and above all its image, which only an update moves.
 * The result is the same object content when nothing had to change, so "up to date" is a comparison.
 */
export function converge(
  current: SwarmServiceSpec,
  desired: SwarmServiceSpec,
  { networkId, networkName, env }: Convergence,
): SwarmServiceSpec {
  let container = current.TaskTemplate.ContainerSpec;
  if (env !== undefined) {
    container = withEnv(container, env);
  }
  container = withMounts(container, desired.TaskTemplate.ContainerSpec.Mounts ?? []);
  container = withPrivileges(container, desired.TaskTemplate.ContainerSpec);

  const networks = [...(current.TaskTemplate.Networks ?? [])];
  if (!networks.some((network) => network.Target === networkId || network.Target === networkName)) {
    networks.push({ Target: networkId });
  }

  const ports = withPorts(current.EndpointSpec?.Ports ?? [], desired.EndpointSpec?.Ports ?? []);
  const update = sameConfig(current.UpdateConfig, desired.UpdateConfig ?? {})
    ? current.UpdateConfig
    : { ...current.UpdateConfig, ...desired.UpdateConfig };
  const rollback = sameConfig(current.RollbackConfig, desired.RollbackConfig ?? {})
    ? current.RollbackConfig
    : { ...current.RollbackConfig, ...desired.RollbackConfig };

  return {
    ...current,
    Labels: { ...current.Labels, ...MANAGED_LABELS },
    TaskTemplate: { ...current.TaskTemplate, ContainerSpec: container, Networks: networks },
    // Stopped by hand, to put a backup back for one: what setup is asked for is a panel that runs.
    Mode: current.Mode?.Replicated?.Replicas === 0 ? desired.Mode : current.Mode,
    UpdateConfig: update,
    RollbackConfig: rollback,
    // Docker leaves out an empty list, which a node's engine has.
    EndpointSpec:
      ports.length === 0 && current.EndpointSpec?.Ports === undefined
        ? current.EndpointSpec
        : { ...current.EndpointSpec, Ports: ports },
  };
}
