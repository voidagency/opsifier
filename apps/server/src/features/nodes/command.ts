import type { AppDeps } from "../../core/context";
import { PANEL_SERVICE } from "../server/disk";
import { defaultPanelDomain, readPanelDomain } from "../server/panel-host";

const INSTALLER = "https://raw.githubusercontent.com/voidagency/opsifier/main/scripts/install.sh";
const OFFICIAL_IMAGE = "ghcr.io/voidagency/opsifier";

const isLoopbackHost = (host: string): boolean =>
  host === "localhost" || host.endsWith(".localhost") || host === "[::1]" || /^127\./.test(host);

/**
 * The address another server can reach this panel on: the one whoever asks is using, unless that one
 * only means something on their own machine.
 */
export function reachableOrigin(deps: Pick<AppDeps, "db" | "config">, origin: string): string {
  if (!isLoopbackHost(new URL(origin).hostname)) {
    return origin;
  }
  const domain = readPanelDomain(deps.db).customDomain ?? defaultPanelDomain(deps);
  return domain === null ? origin : `https://${domain}`;
}

/** An argument as a shell takes it, unchanged, whatever it holds. */
const quoted = (value: string): string =>
  /^[A-Za-z0-9_./:@=-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;

/** What the installer is told so that the node gets this panel's own version, and not a newer one. */
async function releaseOptions(deps: Pick<AppDeps, "config" | "docker">): Promise<string[]> {
  const panel = await deps.docker.inspectService(PANEL_SERVICE).catch(() => null);
  const image = panel?.spec.TaskTemplate.ContainerSpec.Image ?? null;
  return image === null || image.startsWith(`${OFFICIAL_IMAGE}:`)
    ? ["--version", deps.config.version]
    : ["--image", image];
}

const installer = (options: readonly string[]): string =>
  `curl -fsSL ${INSTALLER} | sudo bash -s -- ${options.map(quoted).join(" ")}`;

/** What to run on the other server. It holds a secret, so it is shown once and never logged. */
export async function joinCommand(
  deps: Pick<AppDeps, "config" | "docker" | "db">,
  origin: string,
  code: string,
): Promise<string> {
  const address = `${reachableOrigin(deps, origin)}/join/${code}`;
  return installer(["--join", address, ...(await releaseOptions(deps))]);
}

/** What makes a server that was removed from this panel a panel of its own again. */
export const leaveCommand = (): string => installer(["--leave"]);
