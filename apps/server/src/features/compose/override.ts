import { isDeepStrictEqual } from "node:util";
import { toYaml } from "../../core/yaml";
import { DOCKERFILE_FRONTEND } from "../service-tabs/source/build/builders";
import { composeChildAddress, projectNetworkName, projectProxyNetworkName } from "../services/compile";
import { RAW_PACKETS } from "../services/compile/deploy";
import { type CopiedFrom, idLabel } from "../services/compile/names";
import { pullsItsImage } from "./images";
import { childAddresses } from "./network-names";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** How the generated override refers to the project's networks. Not names a stack would pick by accident. */
const PROJECT_NETWORK_KEY = "opsifier_project_network";
const PROXY_NETWORK_KEY = "opsifier_proxy_network";
/** And to the one each child starts on, in a project whose network is closed. */
const START_NETWORK_KEY = "opsifier_start_network";

const PANEL_KEYS: ReadonlySet<string> = new Set([PROJECT_NETWORK_KEY, PROXY_NETWORK_KEY, START_NETWORK_KEY]);

export interface OverrideChild {
  name: string;
  /** Services with their own networks stay on them. Those without have to be kept on `default`. */
  declaresNetworks: boolean;
  /** Set when the child runs on the host or another container's network, and cannot join a network. */
  networkMode: string | null;
  /** The image it runs, when it names one. */
  image?: string | null;
  /** The build of that image the file asks for, such as `linux/amd64`, when it does. */
  platform?: string;
  /** Runs an image it does not build, which Compose then pulls on every deploy. See `pullsItsImage`. */
  pullAlways?: boolean;
  /** The panel saw to that image itself, and Compose runs what is on the server. See `settleImages`. */
  isHere?: boolean;
  /**
   * Builds its image: the build then pulls every image it starts from rather than take the store's,
   * runs Docker's frontend at the version the panel pins, and keeps its caches to the project's builds.
   */
  builds?: boolean;
  /** The file says nothing of its log, which Docker would then keep whole for as long as it runs. */
  limitLog?: boolean;
}

/** What a service's log may take on the server, as for an App. */
const LIMITED_LOG = { driver: "json-file", options: { "max-file": "3", "max-size": "10m" } };

export interface OverrideInput {
  project: string;
  /** The service's own name. */
  service: string;
  /** The service's stable identifier. */
  id?: string | null;
  /** The stack's qualified name, which is also its Compose project. */
  qualified: string;
  /** The stacks this one is a copy of, whose children's addresses its own children answer to as well. */
  copyOf?: readonly CopiedFrom[];
  children: readonly OverrideChild[];
  /**
   * In a project whose network is closed: every network the stack has of its own, by its name in the file, which
   * are then closed too, and no child writes its packets itself. Null in any other project.
   */
  closes?: readonly string[] | null;
}

/**
 * What every build of a stack is given, as an App's build is: the frontend, which neither a syntax
 * line nor an argument of the file can then pick, and the project its `RUN --mount=type=cache` caches
 * belong to, since the server's one builder otherwise shares them by id with every other project.
 * Compose merges these into the file's own arguments, the override's winning.
 */
const buildArgs = (project: string) => ({
  BUILDKIT_SYNTAX: DOCKERFILE_FRONTEND,
  BUILDKIT_CACHE_MOUNT_NS: project,
});

/**
 * A network of a stack that leads nowhere. An overlay, whatever the file says: the server has an address on every
 * bridge it makes, closed or not, and a child would reach through it whatever listens on the server.
 */
const CLOSED_NETWORK = { driver: "overlay", attachable: true, internal: true };

/** Has Docker give the server no address on a bridge, which nothing on it can then reach the server by. */
const NO_ADDRESS = { "com.docker.network.bridge.inhibit_ipv4": "true" };

/**
 * What a child of such a stack starts on. Docker asks for the network a container was made on, by its name, as it
 * joins each of the others, in no order: an overlay that nothing on this server uses yet isn't found, and a child
 * with several then starts, or doesn't, by chance. A bridge is always found. This one leads nowhere either.
 */
const START_NETWORK = { driver: "bridge", internal: true, enable_ipv6: false, driver_opts: NO_ADDRESS };

/** Before any network of the file: Compose makes a child on the first one, by this. */
const FIRST = 1_000_000;

/**
 * Marks every child as the panel's, and puts it on the project's networks: the one other services
 * reach it on, and the one domains reach it on. Nothing the file says about the workload is changed,
 * except that an image the stack does not build is pulled again rather than taken from the store, unless
 * the panel just saw to it, a build pulls the images it starts from, with the frontend and the cache
 * namespace the panel gives, and a log nobody set a limit to gets one.
 */
export function renderComposeOverride(input: OverrideInput): string {
  const { project, service, id, qualified, copyOf = [], children, closes = null } = input;
  const services: Record<string, unknown> = {};
  for (const child of children) {
    services[child.name] = {
      labels: {
        "opsifier.project": project,
        "opsifier.service": service,
        "opsifier.type": "compose",
        ...idLabel(id),
      },
      ...(child.pullAlways === true ? { pull_policy: child.isHere === true ? "never" : "always" } : {}),
      ...(child.builds === true ? { build: { pull: true, args: buildArgs(project) } } : {}),
      ...(child.limitLog === true ? { logging: LIMITED_LOG } : {}),
      ...(closes === null ? {} : { cap_drop: [RAW_PACKETS] }),
      ...(child.networkMode === null
        ? {
            networks: {
              ...(child.declaresNetworks ? {} : { default: {} }),
              [PROJECT_NETWORK_KEY]: { aliases: childAddresses(qualified, child.name, copyOf) },
              [PROXY_NETWORK_KEY]: { aliases: [composeChildAddress(qualified, child.name)] },
              ...(closes === null ? {} : { [START_NETWORK_KEY]: { priority: FIRST } }),
            },
          }
        : {}),
    };
  }
  return toYaml({
    services,
    networks: {
      default: {},
      ...Object.fromEntries((closes ?? []).map((name) => [name, CLOSED_NETWORK])),
      ...(closes === null ? {} : { [START_NETWORK_KEY]: START_NETWORK }),
      [PROJECT_NETWORK_KEY]: { name: projectNetworkName(project), external: true },
      [PROXY_NETWORK_KEY]: { name: projectProxyNetworkName(project), external: true },
    },
  });
}

/**
 * The networks a stack has of its own, by their names in the file: all it declares, whoever is on them, and the
 * one its children are on when they name none.
 */
export const ownNetworks = (file: Record<string, unknown>): string[] => [
  ...new Set([
    "default",
    ...Object.keys(isRecord(file.networks) ? file.networks : {}).filter((key) => !PANEL_KEYS.has(key)),
  ]),
];

/** What a child asks for that a closed network can't give it, in words. Null when none does. */
export function asksOut(config: Record<string, unknown>): string | null {
  for (const [name, child] of Object.entries(isRecord(config.services) ? config.services : {})) {
    if (!isRecord(child)) {
      continue;
    }
    if (child.network_mode === "host") {
      return `${name} asks for the network of the server itself, in its network_mode.`;
    }
    if (Array.isArray(child.ports) && child.ports.length > 0) {
      return `${name} publishes a port on the server. Take its ports out of the file: its sites answer on their domains, through the proxy.`;
    }
  }
  return null;
}

/** Whether nothing was added to the network children start on, by a file that names it too. */
function startsClosed(network: unknown): boolean {
  if (!isRecord(network)) {
    return false;
  }
  const { driver, internal, enable_ipv6, driver_opts, ipam, external } = network;
  return (
    driver === START_NETWORK.driver &&
    internal === true &&
    enable_ipv6 !== true &&
    external !== true &&
    isDeepStrictEqual(driver_opts, NO_ADDRESS) &&
    (!isRecord(ipam) || Object.keys(ipam).length === 0)
  );
}

/** The networks a stack is about to have that lead somewhere, as Compose resolved it for the last time. */
export function leadingOut(config: Record<string, unknown>): string[] {
  const networks = isRecord(config.networks) ? config.networks : {};
  const own = ownNetworks(config).filter((name) => {
    const network = networks[name];
    return !(isRecord(network) && network.internal === true && network.driver === "overlay");
  });
  return startsClosed(networks[START_NETWORK_KEY]) ? own : [...own, START_NETWORK_KEY];
}

/**
 * Reads what the override needs from a Compose file that is known to parse, before Compose has read
 * the stack. Only the file on the page is known then, so its children are all there is to mark.
 */
export function overrideChildren(file: { services: Record<string, unknown> }): OverrideChild[] {
  return Object.entries(file.services)
    .filter(([, child]) => typeof child === "object" && child !== null)
    .map(([name, child]) => {
      const service = child as { networks?: unknown; network_mode?: unknown };
      const networks = service.networks;
      return {
        name,
        declaresNetworks: Array.isArray(networks)
          ? networks.length > 0
          : typeof networks === "object" && networks !== null
            ? Object.keys(networks).length > 0
            : false,
        networkMode: typeof service.network_mode === "string" ? service.network_mode : null,
      };
    });
}

/**
 * Reads what the override needs from what Compose resolved: every child, those an included file
 * brings in among them, with the image it really runs. Compose keeps a child that names no network on
 * `default`, and it stays there once the override names the project's networks.
 */
export function resolvedOverrideChildren(config: Record<string, unknown>, stack: string): OverrideChild[] {
  const services = isRecord(config.services) ? config.services : {};
  return Object.entries(services).flatMap(([name, child]) => {
    if (!isRecord(child)) {
      return [];
    }
    const networks = isRecord(child.networks) ? child.networks : {};
    return [
      {
        name,
        declaresNetworks: !Object.hasOwn(networks, "default"),
        networkMode: typeof child.network_mode === "string" ? child.network_mode : null,
        image: typeof child.image === "string" ? child.image : null,
        ...(typeof child.platform === "string" ? { platform: child.platform } : {}),
        pullAlways: pullsItsImage(child, stack),
        builds: isRecord(child.build),
        limitLog: !isRecord(child.logging),
      },
    ];
  });
}
