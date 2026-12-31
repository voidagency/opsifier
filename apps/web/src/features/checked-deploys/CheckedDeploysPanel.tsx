import { type CheckedDeploy, checkedRevertActionType } from "@opsifier/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Images, ShieldCheck, Undo2 } from "lucide-react";
import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatDateTime, formatRelativeTime, NO_VALUE } from "../../lib/format";
import { errorMessage } from "../../lib/forms";
import {
  Button,
  ConfirmDialog,
  ErrorState,
  Lamp,
  MonoValue,
  SectionIntro,
  stateFromCheckedDeploy,
  Table,
  TBody,
  TD,
  TH,
  THead,
  Tooltip,
  TR,
  toast,
} from "../../ui";
import { serviceKey } from "../services/api";
import { LiveActionPanel, useLiveAction } from "../services/LiveAction";
import { CHECKED_ACTION_TYPES, checkedDeploysApi, checkedDeploysQuery, isOutOfReach } from "./api";
import { CheckedDeployView } from "./CheckedDeployView";
import { useCheckedDeploy } from "./useCheckedDeploy";
import { checkedSummary, databasesToPutBack } from "./words";

/** The step in which everything goes back. Nothing stops it any more: half of it would be worse than either. */
const UNDO_PHASE = "undo";

function PagesCell({ pages: { compared, worse } }: Pick<CheckedDeploy, "pages">) {
  const { t } = useTranslation("service-checked-deploys");
  if (compared === 0) {
    return <span className="text-muted">{NO_VALUE}</span>;
  }
  return worse === 0
    ? t("pages.held", { count: compared })
    : t("pages.worse", { count: worse, total: compared });
}

function VersionCell({ release, tag, previousRelease }: CheckedDeploy) {
  const { t } = useTranslation("service-checked-deploys");
  if (release === null) {
    return tag === null ? <span className="text-muted">{NO_VALUE}</span> : <MonoValue value={tag} />;
  }
  return (
    <span className="whitespace-nowrap">
      <MonoValue value={`#${release}`} />
      {previousRelease !== null && (
        <span className="ml-2 text-muted">{t("detail.from", { number: previousRelease })}</span>
      )}
    </span>
  );
}

/** Says what comes back and what is lost with it, then asks for the service's name. */
function UndoDialog({
  service,
  deploy,
  sharers,
  onClose,
  onConfirm,
}: {
  service: string;
  deploy: CheckedDeploy;
  /** The other services that work with the databases that go back. */
  sharers: string[];
  onClose: () => void;
  onConfirm: () => Promise<void>;
}) {
  const { t } = useTranslation("service-checked-deploys");
  const databases = databasesToPutBack(deploy);
  const number = deploy.previousRelease;
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
      title={t("revert.title")}
      description={t(databases.length > 0 ? "revert.description" : "revert.descriptionNoData", { number })}
      confirmLabel={t("revert.confirm")}
      confirmText={service}
      onConfirm={onConfirm}
    >
      <ul className="grid list-disc gap-1.5 pl-5 text-sm">
        {databases.length > 0 && (
          <>
            <li>{t("revert.databases", { names: databases.join(", ") })}</li>
            <li>{t("revert.lost")}</li>
          </>
        )}
        {sharers.length > 0 && <li>{t("revert.shared", { names: sharers.join(", ") })}</li>}
        <li>{t("revert.files")}</li>
      </ul>
    </ConfirmDialog>
  );
}

/**
 * The newest deployments that proved themselves, or did not, each with its pages before and after. Only for
 * what can be deployed with a check, and for who may deploy it: nothing shows here otherwise.
 */
export function CheckedDeploysPanel({
  project,
  service,
  busy,
}: {
  project: string;
  service: string;
  /** Something is going on with the service, this or anything else. */
  busy: boolean;
}) {
  const { t, i18n } = useTranslation(["service-checked-deploys", "common"]);
  const queryClient = useQueryClient();
  const { data, error, refetch } = useQuery(checkedDeploysQuery(project, service));
  const refresh = useCallback(
    () => queryClient.invalidateQueries({ queryKey: serviceKey(project, service) }),
    [queryClient, project, service],
  );
  const { live, run } = useLiveAction({ project, service, types: CHECKED_ACTION_TYPES, onEnd: refresh });
  const deployment = useCheckedDeploy({ project, service });
  const [viewing, setViewing] = useState<string | null>(null);
  const [undoing, setUndoing] = useState<CheckedDeploy | null>(null);

  if (data === undefined) {
    return error === null || isOutOfReach(error) ? null : (
      <section aria-label={t("title")} className="grid grid-cols-1 gap-3">
        <SectionIntro pictogram="test" title={t("title")} />
        <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />
      </section>
    );
  }
  if (data.unavailable === "not_supported") {
    return null;
  }

  /** Answers once the panel has taken it on. The end is said when it comes. */
  const undo = (deploy: CheckedDeploy) =>
    new Promise<void>((accepted, refused) => {
      run(async () => {
        const action = await checkedDeploysApi.revert(project, service, deploy.id, service);
        accepted();
        return action;
      }).then((ended) => {
        if (ended.status === "succeeded") {
          toast.success(
            t("toast.undone"),
            t(databasesToPutBack(deploy).length > 0 ? "outcome.revertedWithData" : "outcome.reverted", {
              number: deploy.previousRelease,
            }),
          );
        } else if (ended.status !== "cancelled") {
          toast.error(t("toast.stuck"), ended.error ?? undefined);
        }
      }, refused);
    });

  const busyReason = busy || live !== null ? t("busy") : undefined;
  // While it goes back it is stopped for a moment, which is no reason of its own.
  const reason = busyReason ?? (data.unavailable === null ? undefined : t(`unavailable.${data.unavailable}`));
  const goingBack = live !== null && (live.type === checkedRevertActionType || live.phase === UNDO_PHASE);
  const viewed = data.items.find(({ id }) => id === viewing);
  const sharersOf = (deploy: CheckedDeploy) => {
    const goingBackToo = new Set(databasesToPutBack(deploy));
    const shared = data.databases.filter((database) => goingBackToo.has(database.service));
    return [...new Set(shared.flatMap(({ sharedWith }) => sharedWith))];
  };

  return (
    <section aria-label={t("title")} className="grid grid-cols-1 gap-3">
      <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-2">
        <SectionIntro pictogram="test" title={t("title")} description={t("description")} />
        <Button
          icon={<ShieldCheck aria-hidden="true" className="size-4" />}
          disabledReason={reason}
          onClick={deployment.ask}
        >
          {t("deploy")}
        </Button>
      </div>
      {live !== null && (
        <LiveActionPanel
          live={live}
          title={t(live.type === checkedRevertActionType ? "reverting" : "running")}
          stopLabel={goingBack ? undefined : t("stop")}
        />
      )}
      {data.items.length === 0 ? (
        live === null && <p className="text-sm text-muted">{t("none")}</p>
      ) : (
        <Table>
          <THead>
            <TR>
              <TH>{t("columns.outcome")}</TH>
              <TH>{t("columns.version")}</TH>
              <TH>{t("columns.pages")}</TH>
              <TH>{t("columns.when")}</TH>
              <TH>
                <span className="sr-only">{t("columns.actions")}</span>
              </TH>
            </TR>
          </THead>
          <TBody>
            {data.items.map((deploy) => (
              <TR key={deploy.id}>
                <TD className="py-2">
                  <Lamp
                    state={stateFromCheckedDeploy(deploy)}
                    label={t(`status.${deploy.status}`)}
                    showLabel
                  />
                  <p className="max-w-prose min-w-56 text-sm text-muted">{checkedSummary(deploy, t)}</p>
                  {deploy.stillWorse.length > 0 && (
                    <p className="max-w-prose min-w-56 text-sm">
                      {t("detail.still", { pages: deploy.stillWorse.join(", ") })}
                    </p>
                  )}
                  {deploy.stillShown.length > 0 && (
                    <p className="max-w-prose min-w-56 text-sm">
                      {t("detail.shown", { pages: deploy.stillShown.join(", ") })}
                    </p>
                  )}
                </TD>
                <TD>
                  <VersionCell {...deploy} />
                </TD>
                <TD className="whitespace-nowrap">
                  <PagesCell pages={deploy.pages} />
                </TD>
                <TD className="whitespace-nowrap">
                  <Tooltip content={formatDateTime(deploy.startedAt, i18n.language)}>
                    <button type="button">{formatRelativeTime(deploy.startedAt, i18n.language)}</button>
                  </Tooltip>
                </TD>
                <TD>
                  <span className="flex flex-wrap justify-end gap-2">
                    {deploy.canRevert && (
                      <Button
                        size="sm"
                        icon={<Undo2 aria-hidden="true" className="size-3.5" />}
                        tooltip={t("undoHint", { number: deploy.previousRelease })}
                        disabledReason={busyReason}
                        onClick={() => setUndoing(deploy)}
                      >
                        {t("undo")}
                      </Button>
                    )}
                    <Button
                      size="sm"
                      icon={<Images aria-hidden="true" className="size-3.5" />}
                      onClick={() => setViewing(deploy.id)}
                    >
                      {t("view")}
                    </Button>
                  </span>
                </TD>
              </TR>
            ))}
          </TBody>
        </Table>
      )}
      {deployment.dialog}
      {viewed !== undefined && (
        <CheckedDeployView
          project={project}
          service={service}
          id={viewed.id}
          undoReason={busyReason}
          onClose={() => setViewing(null)}
          onUndo={() => {
            setViewing(null);
            setUndoing(viewed);
          }}
        />
      )}
      {undoing !== null && (
        <UndoDialog
          service={service}
          deploy={undoing}
          sharers={sharersOf(undoing)}
          onClose={() => setUndoing(null)}
          onConfirm={() => undo(undoing)}
        />
      )}
    </section>
  );
}
