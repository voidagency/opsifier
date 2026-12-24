import type { PrivateEndpoint, ProjectNetworkState } from "@opsifier/contract";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { Lamp, MonoValue } from "../../ui";
import { useProjectRole } from "../auth/identity";
import { useServerName, useServers } from "../nodes/servers";
import { ConnectionRow } from "../services/ConnectionRow";
import { projectNetworkQuery } from "./api";
import { addressOf } from "./ProjectNetwork";

const REFRESH_MS = 10_000;

/** Where one service answers inside its project. Nothing on a panel with one server, nor for a viewer. */
function useEndpoint(
  project: string,
  service: string,
): { network: ProjectNetworkState; endpoint: PrivateEndpoint } | null {
  const role = useProjectRole(project);
  const { data } = useQuery({
    ...projectNetworkQuery(project),
    enabled: useServers().length > 1 && role !== null && role !== "viewer",
    refetchInterval: REFRESH_MS,
  });
  const endpoint = data?.endpoints.find((entry) => entry.service === service);
  return data === undefined || endpoint === undefined ? null : { network: data, endpoint };
}

/** Whether the project's other servers reach a service, and at what address. Nothing when it has no other. */
export function OtherServersRow({ project, service }: { project: string; service: string }) {
  const { t, i18n } = useTranslation("private-network");
  const nameOf = useServerName();
  const administrator = useProjectRole(project) === "admin";
  const found = useEndpoint(project, service);
  if (found === null || found.network.servers.length < 2) {
    return null;
  }
  const { network, endpoint } = found;
  const others = network.servers.map(({ server }) => server).filter((name) => name !== endpoint.server);
  const missing = others.filter((name) => !endpoint.reachableFrom.includes(name));
  const list = (servers: readonly string[]) =>
    new Intl.ListFormat(i18n.language, { type: "conjunction" }).format(servers.map(nameOf));
  const settling = network.servers.some(({ state }) => state === "starting");
  // The row already names the others: they are only told apart when some of them get through.
  const servers = missing.length < others.length ? list(missing) : null;
  const said = !network.enabled
    ? t("service.off")
    : missing.length === 0
      ? t("service.reached")
      : servers === null
        ? t(settling ? "service.settling" : "service.missing")
        : t(settling ? "service.settlingSome" : "service.missingSome", { servers });

  return (
    <ConnectionRow
      lamp={
        <Lamp
          state={
            !network.enabled
              ? "stopped"
              : missing.length === 0
                ? "running"
                : settling
                  ? "progress"
                  : missing.length < others.length
                    ? "degraded"
                    : "failed"
          }
          label={said}
        />
      }
      pictogram="network"
      label={t("service.from", { servers: list(others) })}
    >
      {network.enabled && missing.length === 0 ? (
        <MonoValue
          value={addressOf(endpoint)}
          copy
          copyLabel={t("service.copy")}
          truncate
          className="text-sm"
        />
      ) : administrator ? (
        <Link
          to="/projects/$project/settings"
          params={{ project }}
          hash="private-network"
          className="text-sm text-muted underline-offset-4 hover:text-ink hover:underline"
        >
          {said}
        </Link>
      ) : (
        <span className="text-sm text-muted">{said}</span>
      )}
    </ConnectionRow>
  );
}

/** What the other services of the project call an app by, from its own server and from the others. */
export function PrivateAddress({ project, service }: { project: string; service: string }) {
  const { t } = useTranslation("private-network");
  const found = useEndpoint(project, service);
  if (found === null) {
    return null;
  }
  return (
    <section className="grid gap-3 border-b px-4 py-6 md:px-6 lg:px-8">
      <h2 className="eyebrow">{t("service.heading")}</h2>
      <div className="max-w-[900px] border-t">
        <ConnectionRow pictogram="node" label={t("service.project")}>
          <MonoValue
            value={addressOf(found.endpoint)}
            copy
            copyLabel={t("service.copy")}
            truncate
            className="text-sm"
          />
        </ConnectionRow>
        <OtherServersRow project={project} service={service} />
      </div>
    </section>
  );
}
