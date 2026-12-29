import { PROXY_CONTAINER } from "../../bootstrap/proxy-container";
import type { AppDeps } from "../../core/context";
import { runInDatabase, SUCCESS_MARKER } from "../databases/exec";
import { PROXY_SERVICE } from "../projects/network";
import { externalUrl, listDomainRows } from "../service-tabs/domains/service";
import { qualifiedName } from "../services/compile";
import { REGISTRY_ROOT } from "../services/compile/registry";
import { findService } from "../services/repo";
import type { MoveContext } from "./context";
import { targetOf } from "./files";
import type { AboutServices, Probed } from "./wire";

const ANSWERED = "opsifier-answered";
/** A first page can take long: what it needs may still be starting, or be made for another processor. */
const ANSWER_SECONDS = 60;

/**
 * Asks for one page the way the proxy does, from where it runs, and says how the answer starts. What is
 * sent stays open until then: some take a request that ends too early for given up. It is cut off after
 * the first line, since `nc` would otherwise stay for as long as it may, the site gone or not.
 */
export const PROBE_SCRIPT = `command -v nc >/dev/null 2>&1 && command -v mkfifo >/dev/null 2>&1 || exit 0
f="/tmp/opsifier-probe-$$"; mkfifo "$f.in" "$f.out" || exit 0
exec 3<>"$f.in"
printf 'GET %s HTTP/1.1\\r\\nHost: %s\\r\\nUser-Agent: opsifier\\r\\nAccept: */*\\r\\nX-Forwarded-Proto: https\\r\\nConnection: close\\r\\n\\r\\n' "$PROBE_PATH" "$PROBE_HOST" >&3
timeout ${ANSWER_SECONDS} nc "$PROBE_SERVICE" "$PROBE_PORT" <&3 >"$f.out" 2>/dev/null &
IFS= read -r line <"$f.out"
kill $! 2>/dev/null
rm -f "$f.in" "$f.out"
printf '%s %s\\n' ${ANSWERED} "$line" | tr -d '\\r'
echo ${SUCCESS_MARKER}`;

async function ask(
  deps: Pick<AppDeps, "docker">,
  at: { service: string; port: number; host: string; path: string },
  signal: AbortSignal,
): Promise<number | null> {
  const container = await deps.docker.inspectPlainContainer(PROXY_CONTAINER);
  const { ok, output } = await runInDatabase(
    deps,
    PROXY_SERVICE,
    {
      command: ["sh", "-c", PROBE_SCRIPT],
      env: [
        `PROBE_SERVICE=${at.service}`,
        `PROBE_PORT=${at.port}`,
        `PROBE_HOST=${at.host}`,
        `PROBE_PATH=${at.path}`,
      ],
      ...(container?.state === "running" ? { containerId: PROXY_CONTAINER } : {}),
    },
    { timeoutMs: (ANSWER_SECONDS + 15) * 1000, signal },
  );
  if (!ok || !output.includes(ANSWERED)) {
    return null;
  }
  const status = new RegExp(`${ANSWERED} HTTP/\\d(?:\\.\\d)? (\\d{3})`).exec(output)?.[1];
  return status === undefined ? 0 : Number(status);
}

/** What the running services with an address of their own answer on it. */
export async function probeSites(
  deps: AppDeps,
  { project, services }: AboutServices,
  ctx: MoveContext,
): Promise<{ sites: Probed[] }> {
  const sites = await Promise.all(
    services.map(async ({ name, running }): Promise<Probed[]> => {
      const target = targetOf({ project, service: name });
      const primary = running ? listDomainRows(deps.db, target).find((row) => row.isPrimary) : undefined;
      // One that only answers over HTTPS itself can't be asked with what the proxy's image has.
      if (primary === undefined || primary.destinationProtocol !== "http") {
        return [];
      }
      const { host, wildcard, port, path, stripPath, destinationPath } = primary;
      const isRegistry = findService(deps.db, project, name)?.spec.registry != null;
      const status = await ask(
        deps,
        {
          service: qualifiedName(project, name),
          port,
          host: wildcard ? `opsifier-probe.${host}` : host,
          path: isRegistry
            ? REGISTRY_ROOT
            : `${destinationPath === "/" ? "" : destinationPath}${stripPath ? "/" : path}`,
        },
        ctx.signal,
      ).catch(() => null);
      return [{ service: name, url: externalUrl(primary), status }];
    }),
  );
  return { sites: sites.flat() };
}
