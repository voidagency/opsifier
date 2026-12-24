import { nodePort, type PrivateServer } from "@opsifier/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Pencil } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { errorMessage, useForm } from "../../lib/forms";
import {
  Button,
  Dialog,
  ErrorState,
  Field,
  FormBanner,
  Input,
  Skeleton,
  Table,
  TBody,
  TD,
  TH,
  THead,
  TR,
  toast,
} from "../../ui";
import { useServerName, useServers } from "../nodes/servers";
import { privateNetworkApi, privateNetworkQuery } from "./api";
import { isServerSettling, NetworkLinks, ServerState } from "./state";

const REFRESH_MS = 10_000;
const SETTLING_MS = 2_000;

function PortDialog({ server, onClose }: { server: PrivateServer; onClose: () => void }) {
  const { t } = useTranslation(["private-network", "common"]);
  const queryClient = useQueryClient();
  const name = useServerName()(server.server);
  const form = useForm({
    t,
    initialValues: { port: String(server.port) },
    validate: ({ port }) => ({
      port: nodePort.safeParse(port).success ? undefined : t("servers.portInvalid"),
    }),
    onSubmit: async ({ port }) => {
      const state = await privateNetworkApi.setPort(server.server, Number(port));
      queryClient.setQueryData(privateNetworkQuery.queryKey, state);
      onClose();
      toast.success(t("servers.saved", { server: name, port }));
    },
  });
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && onClose()}
      size="sm"
      title={t("servers.portTitle", { server: name })}
      description={t("servers.portDescription")}
      onSubmit={form.handleSubmit}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t("common:actions.cancel")}
          </Button>
          <Button type="submit" variant="primary" pending={form.pending}>
            {t("servers.save")}
          </Button>
        </>
      }
    >
      <div className="grid gap-4">
        {form.banner && <FormBanner>{form.banner}</FormBanner>}
        <Field label={t("servers.port")} hint={t("servers.portHint")} error={form.errors.port}>
          <Input {...form.field("port")} mono inputMode="numeric" autoComplete="off" autoFocus />
        </Field>
      </div>
    </Dialog>
  );
}

/** Settings, Nodes: how the servers of this panel meet each other, and the port to open for it. */
export function ServersNetwork() {
  const { t } = useTranslation(["private-network", "common"]);
  const nameOf = useServerName();
  const several = useServers().length > 1;
  const [changing, setChanging] = useState<PrivateServer | null>(null);
  const { data, error, refetch } = useQuery({
    ...privateNetworkQuery,
    enabled: several,
    refetchInterval: ({ state }) =>
      state.data?.servers.some(isServerSettling) === true ? SETTLING_MS : REFRESH_MS,
  });
  if (!several) {
    return null;
  }
  return (
    <section aria-labelledby="private-network" className="grid grid-cols-[minmax(0,1fr)] gap-4">
      <div>
        <h2 id="private-network" className="text-md font-medium">
          {t("title")}
        </h2>
        <p className="mt-1 max-w-[70ch] text-sm text-muted">{t("servers.description")}</p>
      </div>
      {data === undefined ? (
        error === null ? (
          <Skeleton className="h-24" />
        ) : (
          <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />
        )
      ) : (
        <>
          <Table>
            <THead>
              <TR>
                <TH>{t("servers.server")}</TH>
                <TH>{t("servers.state")}</TH>
                <TH>{t("servers.address")}</TH>
                <TH numeric>{t("servers.port")}</TH>
                <TH />
              </TR>
            </THead>
            <TBody>
              {data.servers.map((server) => (
                <TR key={server.server}>
                  <TD>{nameOf(server.server)}</TD>
                  <TD className="whitespace-nowrap">
                    <ServerState server={server} />
                  </TD>
                  <TD mono>{server.address ?? "–"}</TD>
                  <TD numeric mono>
                    {server.port}
                  </TD>
                  <TD className="w-0">
                    <Button
                      size="icon"
                      variant="ghost"
                      aria-label={t("servers.change", { server: nameOf(server.server) })}
                      tooltip={t("servers.change", { server: nameOf(server.server) })}
                      onClick={() => setChanging(server)}
                    >
                      <Pencil aria-hidden="true" className="size-4" />
                    </Button>
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
          <NetworkLinks servers={data.servers} links={data.links} />
        </>
      )}
      {changing !== null && <PortDialog server={changing} onClose={() => setChanging(null)} />}
    </section>
  );
}
