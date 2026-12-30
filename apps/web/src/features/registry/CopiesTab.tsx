import {
  MAX_REGISTRY_COPIES,
  REGISTRY_COPY_KEPT_DAYS,
  type RegistryCopies,
  type RegistryCopy,
} from "@opsifier/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Plus } from "lucide-react";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatBytes, formatDateTime, formatRelativeTime, NO_VALUE } from "../../lib/format";
import { errorMessage } from "../../lib/forms";
import {
  Badge,
  Button,
  ConfirmDialog,
  EmptyState,
  ErrorState,
  FormBanner,
  Lamp,
  SectionIntro,
  Skeleton,
  Table,
  TBody,
  TD,
  TH,
  THead,
  TR,
  toast,
  type VisualState,
} from "../../ui";
import { useFollowedAction } from "../activity/FollowedAction";
import { useProjectRole } from "../auth/identity";
import { useServerName } from "../nodes/servers";
import { useActionFollower } from "../services/ActionFollower";
import { serviceKey, useServiceParams } from "../services/api";
import { copiesQuery, registryApi, registryKey } from "./api";
import { lampOf, nameIn, switchObstacle } from "./copies-values";
import { MakeCopyDialog } from "./MakeCopyDialog";
import { SwitchDialog } from "./SwitchDialog";

const PAGE = "px-4 py-6 md:px-6 lg:px-8";
const LINK = "underline decoration-off underline-offset-4 hover:decoration-current";

const originalLamps: Record<RegistryCopies["original"]["state"], VisualState> = {
  answering: "running",
  silent: "failed",
  gone: "stopped",
};

type Place = Pick<RegistryCopy, "project" | "service" | "node">;

/** One registry of the family: which it is, where it is, and what can be asked of it. */
function Member({
  place,
  lamp,
  badges,
  actions,
  isGone = false,
  children,
}: {
  place: Place;
  lamp: ReactNode;
  badges?: ReactNode;
  actions?: ReactNode;
  /** It has no page any more. */
  isGone?: boolean;
  children?: ReactNode;
}) {
  const { t } = useTranslation("registry");
  const { project, service } = useServiceParams();
  const serverName = useServerName();
  const name = nameIn(project, place);
  const isThisOne = place.project === project && place.service === service;
  return (
    <li className="grid grid-cols-[minmax(0,1fr)] gap-2 border-b py-3.5 last:border-b-0">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        {isThisOne || isGone ? (
          <span className="font-mono text-sm [overflow-wrap:anywhere]">{name}</span>
        ) : (
          <Link
            to="/projects/$project/registry/$service"
            params={{ project: place.project, service: place.service }}
            className="font-mono text-sm [overflow-wrap:anywhere] hover:underline"
          >
            {name}
          </Link>
        )}
        {!isGone && (
          <span className="text-sm text-muted">{t("copies.on", { server: serverName(place.node) })}</span>
        )}
        {isThisOne && <Badge>{t("copies.thisOne")}</Badge>}
        {badges}
        <span className="flex-1" />
        {lamp}
      </div>
      {children}
      {actions && <div className="flex flex-wrap gap-2 pt-1">{actions}</div>}
    </li>
  );
}

function OriginalMember({ original }: { original: RegistryCopies["original"] }) {
  const { t } = useTranslation("registry");
  const { state, versions, bytes } = original;
  return (
    <Member
      place={original}
      isGone={state === "gone"}
      badges={<Badge tone="accent">{t("copies.original")}</Badge>}
      lamp={<Lamp state={originalLamps[state]} label={t(`copies.originalStates.${state}`)} showLabel />}
    >
      {versions !== null && (
        <p className="text-sm text-muted tabular-nums">
          {bytes === null || bytes === 0
            ? t("copies.versions", { count: versions })
            : t("copies.holds", { count: versions, size: formatBytes(bytes) })}
        </p>
      )}
    </Member>
  );
}

/** How far a copy is, and what is in its way: in sentences, as each calls for something else to be done. */
function Progress({ copy, original }: { copy: RegistryCopy; original: string }) {
  const { t, i18n } = useTranslation("registry");
  const { state, problem, currentAt, comparedAt, missing, leaving } = copy;
  const when = (at: string) => formatRelativeTime(at, i18n.language);
  const exact = (at: string | null) => (at === null ? undefined : formatDateTime(at, i18n.language));
  return (
    <div className="grid max-w-[75ch] gap-1 text-sm">
      {problem !== null && <p>{t(`copies.problems.${problem}`, { original })}</p>}
      {state === "waiting" && <p>{t("copies.progress.waiting")}</p>}
      {state === "current" && comparedAt !== null && (
        <p title={exact(comparedAt)}>{t("copies.progress.current", { when: when(comparedAt) })}</p>
      )}
      {missing !== null && missing.versions > 0 && (
        <p className="tabular-nums">
          {t("copies.progress.copying", { count: missing.versions, size: formatBytes(missing.bytes) })}
        </p>
      )}
      {state === "late" && (
        <p className="text-muted" title={exact(currentAt)}>
          {currentAt === null
            ? t("copies.progress.never")
            : t("copies.progress.late", { when: when(currentAt) })}
        </p>
      )}
      {leaving > 0 && (
        <p className="text-muted">{t("copies.leaving", { count: leaving, days: REGISTRY_COPY_KEPT_DAYS })}</p>
      )}
    </div>
  );
}

/** What was sent to a copy while it had the place, and that nobody else has. Its tags can be in use since. */
function OnlyHere({ copy, original }: { copy: RegistryCopy; original: string }) {
  const { t, i18n } = useTranslation("registry");
  const { onlyHere, onlyHereDiffering, onlyHereTotal } = copy;
  if (onlyHereTotal === 0) {
    return null;
  }
  return (
    <section className="grid grid-cols-[minmax(0,1fr)] gap-2 pt-1">
      <h3 className="eyebrow">{t("copies.onlyHere.title")}</h3>
      <p className="max-w-[75ch] text-sm">{t("copies.onlyHere.about", { count: onlyHereTotal, original })}</p>
      {onlyHereDiffering > 0 && (
        <p className="max-w-[75ch] text-sm">
          {t("copies.onlyHere.differing", { count: onlyHereDiffering, original })}
        </p>
      )}
      <Table>
        <THead>
          <TR>
            <TH>{t("cleanup.list.version")}</TH>
            <TH numeric>{t("image.columns.size")}</TH>
            <TH className="max-sm:hidden">{t("image.columns.pushed")}</TH>
          </TR>
        </THead>
        <TBody>
          {onlyHere.map(({ image, tag, bytes, pushedAt, differs }) => (
            <TR key={`${image}:${tag}`}>
              <TD className="py-2">
                <Link
                  to="/projects/$project/registry/$service/images"
                  params={{ project: copy.project, service: copy.service }}
                  search={{ image }}
                  className="font-mono text-sm [overflow-wrap:anywhere] hover:underline"
                >
                  {`${image}:${tag}`}
                </Link>
                {differs && (
                  <span className="block text-sm text-muted">
                    {t("copies.onlyHere.differs", { original })}
                  </span>
                )}
              </TD>
              <TD numeric className="whitespace-nowrap">
                {formatBytes(bytes)}
              </TD>
              <TD className="whitespace-nowrap max-sm:hidden">
                {pushedAt === null ? NO_VALUE : formatDateTime(pushedAt, i18n.language)}
              </TD>
            </TR>
          ))}
        </TBody>
      </Table>
      {onlyHereTotal > onlyHere.length && (
        <p className="text-sm text-muted">
          {t("copies.onlyHere.more", { shown: onlyHere.length, count: onlyHereTotal })}
        </p>
      )}
    </section>
  );
}

function CopyMember({
  copy,
  data,
  mayChange,
  mayCheck,
  onSwitch,
  onAgree,
}: {
  copy: RegistryCopy;
  data: RegistryCopies;
  mayChange: boolean;
  mayCheck: boolean;
  onSwitch: () => void;
  onAgree: () => void;
}) {
  const { t } = useTranslation("registry");
  const { project, service } = useServiceParams();
  const queryClient = useQueryClient();
  const [checking, setChecking] = useState(false);
  const original = nameIn(project, data.original);
  const obstacle = switchObstacle(data, copy);

  const check = async () => {
    setChecking(true);
    try {
      await registryApi.checkCopy(copy.project, copy.service);
    } catch (error) {
      toast.error(t("copies.notChecked"), errorMessage(error, t));
    }
    await queryClient.invalidateQueries({ queryKey: registryKey(project, service) });
    setChecking(false);
  };

  return (
    <Member
      place={copy}
      lamp={<Lamp state={lampOf[copy.state]} label={t(`copies.states.${copy.state}`)} showLabel />}
      badges={
        copy.sameServer && (
          <span title={t("copies.sameServerWhy")}>
            <Badge tone="busy">{t("copies.sameServer")}</Badge>
          </span>
        )
      }
      actions={
        (mayCheck || mayChange) && (
          <>
            {mayCheck && (
              <Button size="sm" pending={checking} onClick={check}>
                {t("copies.check")}
              </Button>
            )}
            {mayChange && (
              <Button
                size="sm"
                disabledReason={
                  obstacle === null
                    ? undefined
                    : obstacle === "outdated"
                      ? t("copies.problems.outdated")
                      : t(`copies.switch.${obstacle}`, { original })
                }
                onClick={onSwitch}
              >
                {t("copies.switch.action", { original })}
              </Button>
            )}
          </>
        )
      }
    >
      <Progress copy={copy} original={original} />
      {copy.stopped !== null && (
        <FormBanner tone="warning" title={t("copies.stopped.title", { count: copy.stopped })}>
          {t("copies.stopped.what")}
          {mayChange && (
            <Button size="sm" className="mt-2 flex" onClick={onAgree}>
              {t("copies.stopped.action")}
            </Button>
          )}
        </FormBanner>
      )}
      {data.original.state !== "gone" && <OnlyHere copy={copy} original={original} />}
    </Member>
  );
}

function Copies({
  data,
  mayChange,
  mayCheck,
}: {
  data: RegistryCopies;
  mayChange: boolean;
  mayCheck: boolean;
}) {
  const { t } = useTranslation("registry");
  const { project, service } = useServiceParams();
  const queryClient = useQueryClient();
  const follow = useActionFollower();
  const log = useFollowedAction();
  const [making, setMaking] = useState(false);
  const [switchingTo, setSwitchingTo] = useState<RegistryCopy | null>(null);
  const [letting, setLetting] = useState<RegistryCopy | null>(null);

  const { original, copies, hidden, switching } = data;
  const name = nameIn(project, original);
  const isAlone = copies.length === 0 && hidden === 0;
  // Its accesses, its rules and its addresses change along with its place.
  const refresh = () => queryClient.invalidateQueries({ queryKey: serviceKey(project, service) });

  const make = mayChange && original.state !== "gone" && (
    <Button
      variant="primary"
      icon={<Plus aria-hidden="true" className="size-4" />}
      disabledReason={
        copies.length + hidden >= MAX_REGISTRY_COPIES
          ? t("copies.tooMany", { count: MAX_REGISTRY_COPIES })
          : switching !== null
            ? t("copies.switch.running", { original: name })
            : undefined
      }
      onClick={() => setMaking(true)}
    >
      {t("copies.make")}
    </Button>
  );

  return (
    <div className="grid max-w-[900px] grid-cols-[minmax(0,1fr)] gap-5">
      {switching !== null && (
        <FormBanner tone="info" title={t("copies.switch.running", { original: name })}>
          {t("copies.switch.runningWhat")}{" "}
          <button type="button" className={LINK} onClick={() => log.follow(switching)}>
            {t("copies.switch.follow")}
          </button>
        </FormBanner>
      )}
      {isAlone ? (
        <EmptyState
          illustration="no-services"
          title={t("copies.empty.title")}
          description={t("copies.empty.description")}
          action={make}
        />
      ) : (
        <>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <SectionIntro
              pictogram="duplicate"
              title={t("copies.title")}
              description={t("copies.description")}
            />
            {make}
          </div>
          <ul className="border-y">
            <OriginalMember original={original} />
            {copies.map((copy) => (
              <CopyMember
                key={`${copy.project}/${copy.service}`}
                copy={copy}
                data={data}
                mayChange={mayChange}
                mayCheck={mayCheck && switching === null}
                onSwitch={() => setSwitchingTo(copy)}
                onAgree={() => setLetting(copy)}
              />
            ))}
          </ul>
          {hidden > 0 && <p className="text-sm text-muted">{t("copies.hidden", { count: hidden })}</p>}
        </>
      )}
      {!mayChange && <p className="text-sm text-muted">{t("copies.reserved")}</p>}
      <MakeCopyDialog data={data} open={making} onOpenChange={setMaking} />
      <SwitchDialog
        copy={switchingTo}
        original={original}
        onClose={() => setSwitchingTo(null)}
        onStarted={(action, copy) => {
          const names = { copy: nameIn(project, copy), original: name };
          follow(action.id, {
            success: () => {
              toast.success(t("copies.switch.done", names));
              void refresh();
            },
            failure: (ended) => {
              toast.error(t("copies.switch.failed", names), ended.error ?? undefined);
              void refresh();
            },
          });
          log.follow(action.id);
        }}
      />
      <ConfirmDialog
        open={letting !== null}
        onOpenChange={(open) => !open && setLetting(null)}
        title={t("copies.stopped.dialog", { count: letting?.stopped ?? 0 })}
        description={t("copies.stopped.description", { original: name, days: REGISTRY_COPY_KEPT_DAYS })}
        confirmLabel={t("copies.stopped.confirm")}
        onConfirm={async () => {
          if (letting === null || letting.stopped === null) {
            return;
          }
          await registryApi
            .agreeToRemovals(letting.project, letting.service, letting.stopped)
            .finally(() => queryClient.invalidateQueries({ queryKey: registryKey(project, service) }));
          toast.success(t("copies.stopped.done"));
        }}
      />
      {log.dialog}
    </div>
  );
}

/** A registry and its copies, from the page of any of them. */
export function CopiesTab() {
  const { t } = useTranslation(["registry", "common"]);
  const { project, service } = useServiceParams();
  const role = useProjectRole(project);
  const { data, isError, error, refetch } = useQuery(copiesQuery(project, service));
  return (
    <div className={PAGE}>
      {data !== undefined && role !== null ? (
        <Copies
          data={data}
          mayChange={role === "admin" || role === "maintainer"}
          mayCheck={role !== "viewer"}
        />
      ) : isError ? (
        <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />
      ) : (
        <Skeleton className="h-32 max-w-[900px]" />
      )}
    </div>
  );
}
