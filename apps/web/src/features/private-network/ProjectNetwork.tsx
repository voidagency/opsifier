import type { PrivateEndpoint } from "@opsifier/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { errorMessage } from "../../lib/forms";
import {
  ConfirmDialog,
  ErrorState,
  MonoValue,
  Skeleton,
  Switch,
  Table,
  TBody,
  TD,
  TH,
  THead,
  TR,
  toast,
} from "../../ui";
import { useServerName } from "../nodes/servers";
import { projectQuery } from "../projects/api";
import { privateNetworkApi, projectNetworkQuery } from "./api";
import { isServerSettling, NetworkLinks } from "./state";

const REFRESH_MS = 10_000;
const SETTLING_MS = 2_000;

/** What a service is reached at, as it goes into a setting: the name alone when no port is known. */
export const addressOf = ({ host, port }: Pick<PrivateEndpoint, "host" | "port">): string =>
  port === null ? host : `${host}:${port}`;

function Addresses({ endpoints }: { endpoints: readonly PrivateEndpoint[] }) {
  const { t, i18n } = useTranslation("private-network");
  const nameOf = useServerName();
  const list = new Intl.ListFormat(i18n.language, { type: "unit" });
  return (
    <Table>
      <THead>
        <TR>
          <TH>{t("addresses.service")}</TH>
          <TH>{t("addresses.address")}</TH>
          <TH>{t("addresses.server")}</TH>
          <TH>{t("addresses.from")}</TH>
        </TR>
      </THead>
      <TBody>
        {endpoints.map((endpoint) => (
          <TR key={endpoint.service}>
            <TD mono>{endpoint.service}</TD>
            <TD>
              <MonoValue
                value={addressOf(endpoint)}
                copy
                copyLabel={t("addresses.copy", { service: endpoint.service })}
                className="text-xs"
              />
            </TD>
            <TD>{nameOf(endpoint.server)}</TD>
            <TD>{list.format(endpoint.reachableFrom.map(nameOf))}</TD>
          </TR>
        ))}
      </TBody>
    </Table>
  );
}

/** Whether the services of a project reach each other from one server to another, and at which address. */
export function ProjectNetwork({ project }: { project: string }) {
  const { t } = useTranslation(["private-network", "sandboxes", "common"]);
  const queryClient = useQueryClient();
  const nameOf = useServerName();
  const [pending, setPending] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const { data: own } = useQuery(projectQuery(project));
  const { data, error, refetch } = useQuery({
    ...projectNetworkQuery(project),
    refetchInterval: ({ state }) =>
      state.data?.servers.some(isServerSettling) === true ? SETTLING_MS : REFRESH_MS,
  });

  const turn = async (enabled: boolean) => {
    const state = await privateNetworkApi.turn(project, enabled);
    queryClient.setQueryData(projectNetworkQuery(project).queryKey, state);
  };

  if (own?.closedNetwork === true) {
    return <p className="max-w-[60ch] text-sm text-muted">{t("sandboxes:network.none")}</p>;
  }
  if (data === undefined) {
    return error === null ? (
      <Skeleton className="h-24" />
    ) : (
      <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />
    );
  }
  const { enabled, servers, links, endpoints } = data;
  const spread = servers.length > 1;
  return (
    <div className="grid gap-5">
      <Switch
        checked={enabled}
        disabled={pending}
        label={t("project.switch")}
        hint={t("project.hint")}
        onCheckedChange={async (wanted) => {
          if (!wanted && spread) {
            setLeaving(true);
            return;
          }
          setPending(true);
          try {
            await turn(wanted);
          } catch (failure) {
            toast.error(errorMessage(failure, t));
          } finally {
            setPending(false);
          }
        }}
      />
      {enabled && <NetworkLinks servers={servers} links={links} />}
      {!spread && servers[0] !== undefined && (
        <p className="max-w-[70ch] text-sm text-muted">
          {t("project.together", { server: nameOf(servers[0].server) })}
        </p>
      )}
      {endpoints.length > 0 && <Addresses endpoints={endpoints} />}
      <ConfirmDialog
        open={leaving}
        onOpenChange={setLeaving}
        title={t("project.off.title", { project })}
        description={t("project.off.description")}
        confirmLabel={t("project.off.confirm")}
        onConfirm={() => turn(false)}
      />
    </div>
  );
}
