import type { DirectServer, DirectSite, VisitorsPath } from "@opsifier/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { errorMessage } from "../../lib/forms";
import { Badge, type BadgeTone, Button, Checkbox, Dialog, ErrorState, FormBanner, Skeleton } from "../../ui";
import { useFollowedAction } from "../activity/FollowedAction";
import { directVisitorsApi, directVisitorsKey, directVisitorsQuery, useDirectVisitorsRefresh } from "./api";

/** What goes on is followed by its Action; where a name leads can also change with nobody telling. */
const REFRESH_MS = 15_000;

const tones: Record<VisitorsPath, BadgeTone> = {
  direct: "ok",
  changing: "busy",
  panel: "neutral",
  elsewhere: "off",
  unknown: "off",
};

const isDirect = ({ path }: DirectSite): boolean => path === "direct" || path === "changing";

/** Those the panel can send there, and that don't go there yet. */
const toSend = ({ sites }: DirectServer): DirectSite[] =>
  sites.filter((site) => site.obstacle === null && site.path === "panel");

/** One line on the way the visitors of a node take, for its row. Nothing while nobody can say. */
export function VisitorsFact({ node }: { node: string }) {
  const { t } = useTranslation("direct-visitors");
  useDirectVisitorsRefresh();
  const { data } = useQuery(directVisitorsQuery);
  const server = data?.servers.find((one) => one.node === node);
  if (server === undefined || server.sites.length === 0) {
    return null;
  }
  const count = server.sites.filter(isDirect).length;
  return <p>{t(count === 0 ? "fact.none" : "fact.some", { count, total: server.sites.length })}</p>;
}

function SiteRow({
  site,
  server,
  busy,
  onTurn,
}: {
  site: DirectSite;
  server: DirectServer;
  busy: boolean;
  onTurn: (direct: boolean) => void;
}) {
  const { t } = useTranslation("direct-visitors");
  const direct = isDirect(site);
  const wanted = site.choice === null ? server.on : site.choice === "direct";
  // One that leads there without the panel's doing isn't the panel's to bring back.
  const canTurn = site.obstacle === null && (site.path === "panel" || (direct && wanted));
  return (
    <li className="grid items-center justify-items-start gap-x-3 gap-y-2 border-b py-2.5 last:border-b-0 sm:grid-cols-[minmax(0,1fr)_auto]">
      <div className="grid min-w-0 gap-0.5">
        <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
          <span className="font-mono text-sm break-all">{site.name}</span>
          <Badge tone={tones[site.path]}>{t(`path.${site.path}`)}</Badge>
        </p>
        <p className="text-xs text-muted">
          {site.services.map(({ project, service }) => `${project}/${service}`).join(", ")}
          {site.obstacle !== null && !direct && ` · ${t(`obstacle.${site.obstacle}`)}`}
        </p>
        {site.problem !== null && <p className="text-xs text-bad">{site.problem}</p>}
      </div>
      {canTurn && (
        <Button
          size="sm"
          disabled={busy}
          onClick={() => onTurn(!direct)}
          aria-label={t(direct ? "bringNamed" : "sendNamed", { name: site.name })}
        >
          {t(direct ? "bring" : "send")}
        </Button>
      )}
    </li>
  );
}

function Standing({
  server,
  withoutPassword,
  onAccept,
}: {
  server: DirectServer;
  withoutPassword: boolean;
  onAccept: (accepted: boolean) => void;
}) {
  const { t } = useTranslation("direct-visitors");
  const { node, problem, password, sites, on, address } = server;
  return (
    <div className="grid gap-3">
      <p className="text-sm">
        {t("count", { count: sites.filter(isDirect).length, total: sites.length })}{" "}
        {t(on ? "onHint" : "offHint", { node })}
      </p>
      {address !== null && <p className="text-xs text-muted">{t("address", { address })}</p>}
      {problem !== null && (
        <FormBanner tone="warning">{t(`problem.${problem}`, { node, address: address ?? "" })}</FormBanner>
      )}
      {(password === "same" || password === "own") && (
        <p className="text-xs text-muted">{t(`password.${password}`)}</p>
      )}
      {password === "lost" && (
        <FormBanner tone="warning">
          <p>{t("password.lost", { node })}</p>
          <Checkbox
            className="mt-2"
            label={t("password.accept")}
            checked={withoutPassword}
            onChange={(event) => onAccept(event.currentTarget.checked)}
          />
        </FormBanner>
      )}
    </div>
  );
}

/** The way the visitors of a node's sites take, for all of them and for each, and how to change it. */
export function VisitorsDialog({ node, onClose }: { node: string; onClose: () => void }) {
  const { t } = useTranslation(["direct-visitors", "common"]);
  const queryClient = useQueryClient();
  const { data, error, isPending, refetch } = useQuery({
    ...directVisitorsQuery,
    refetchInterval: REFRESH_MS,
  });
  const [turning, setTurning] = useState<string | null>(null);
  const [failure, setFailure] = useState<unknown>(null);
  const [withoutPassword, setWithoutPassword] = useState(false);
  const log = useFollowedAction();
  useDirectVisitorsRefresh();

  const server = data?.servers.find((one) => one.node === node);
  const accepted = server?.password === "lost" && withoutPassword ? { withoutPassword } : {};
  const isLost = server?.password === "lost" && !withoutPassword;

  const turn = async (what: string, ask: () => ReturnType<typeof directVisitorsApi.setServer>) => {
    setTurning(what);
    setFailure(null);
    try {
      queryClient.setQueryData(directVisitorsKey, await ask());
    } catch (refused) {
      setFailure(refused);
    } finally {
      setTurning(null);
    }
  };
  const busy = turning !== null || server?.actionId != null;
  const waiting = server === undefined ? 0 : toSend(server).length;

  return (
    <>
      <Dialog
        open
        onOpenChange={(open) => !open && onClose()}
        size="lg"
        title={t("title", { node })}
        description={t("description")}
        footer={
          <>
            <Button variant="ghost" onClick={onClose}>
              {t("common:actions.close")}
            </Button>
            {server?.on && (
              <Button
                pending={turning === "bring"}
                disabled={busy}
                onClick={() => turn("bring", () => directVisitorsApi.setServer(node, { on: false }))}
              >
                {t("bringAll")}
              </Button>
            )}
            {server !== undefined && (!server.on || waiting > 0) && (
              <Button
                variant="primary"
                pending={turning === "send"}
                disabled={busy || isLost}
                onClick={() =>
                  turn("send", () => directVisitorsApi.setServer(node, { on: true, ...accepted }))
                }
              >
                {waiting === 0 ? t("sendComing") : t("sendAll", { count: waiting })}
              </Button>
            )}
          </>
        }
      >
        {isPending ? (
          <Skeleton className="h-40" />
        ) : server === undefined ? (
          <ErrorState
            message={error === null ? t("notThere") : errorMessage(error, t)}
            onRetry={() => refetch()}
          />
        ) : (
          <div className="grid gap-4">
            {failure !== null && <FormBanner>{errorMessage(failure, t)}</FormBanner>}
            <Standing server={server} withoutPassword={withoutPassword} onAccept={setWithoutPassword} />
            {server.actionId !== null && (
              <FormBanner tone="info">
                <span className="flex flex-wrap items-center justify-between gap-2">
                  {t("working")}
                  <Button size="sm" onClick={() => server.actionId !== null && log.follow(server.actionId)}>
                    {t("log")}
                  </Button>
                </span>
              </FormBanner>
            )}
            {server.sites.length === 0 ? (
              <p className="text-sm text-muted">{t("noSite")}</p>
            ) : (
              <ul className="border-y" aria-label={t("sites")}>
                {server.sites.map((site) => (
                  <SiteRow
                    key={site.name}
                    site={site}
                    server={server}
                    busy={busy || (isLost && !isDirect(site))}
                    onTurn={(direct) =>
                      turn(site.name, () =>
                        directVisitorsApi.setName(node, site.name, { direct, ...(direct ? accepted : {}) }),
                      )
                    }
                  />
                ))}
              </ul>
            )}
          </div>
        )}
      </Dialog>
      {log.dialog}
    </>
  );
}
