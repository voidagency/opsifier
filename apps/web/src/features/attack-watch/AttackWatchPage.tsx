import type { Attacker, AttackWatch, AttackWatchState } from "@opsifier/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ChevronRight, ShieldAlert } from "lucide-react";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn";
import { formatDateTime, formatRelativeTime } from "../../lib/format";
import { errorMessage } from "../../lib/forms";
import {
  Badge,
  Button,
  ConfirmDialog,
  EmptyState,
  ErrorState,
  FormBanner,
  Lamp,
  MonoValue,
  Segmented,
  Skeleton,
  Sparkline,
  toast,
  type VisualState,
} from "../../ui";
import { useServerNode } from "../nodes/chosen";
import { ServerScope } from "../nodes/ServerScope";
import { useActionFollower } from "../services/ActionFollower";
import { attackWatchKey, attackWatchQuery, switchAttackWatch } from "./api";

const PERIODS = ["1", "7", "30"] as const;
type Period = (typeof PERIODS)[number];

const lamps: Record<AttackWatchState, VisualState> = {
  off: "stopped",
  starting: "progress",
  watching: "running",
  failed: "failed",
  stopping: "progress",
};

/** A country's name in the reader's language, from its two letters. */
function countryName(code: string, language: string): string {
  try {
    return new Intl.DisplayNames([language], { type: "region" }).of(code) ?? code;
  } catch {
    return code;
  }
}

function AttackerRow({ attacker }: { attacker: Attacker }) {
  const { t, i18n } = useTranslation("attack-watch");
  const [open, setOpen] = useState(false);
  const id = useId();
  const { address, country, network, known, attacks, kinds, targets, rules, paths } = attacker;
  const targetName = (target: string) => (target === "panel" ? t("panel") : target);
  const from = [country === null ? null : countryName(country, i18n.language), network].filter(
    (part) => part !== null,
  );
  const details = [
    { key: "targets", values: targets.map(targetName) },
    { key: "paths", values: paths },
    { key: "rules", values: rules },
  ] as const;
  return (
    <li className="border-b last:border-b-0">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((value) => !value)}
        className="grid w-full cursor-pointer grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 py-2.5 text-left hover:bg-wash"
      >
        <ChevronRight
          aria-hidden="true"
          className={cn("size-4 text-muted transition-transform", open && "rotate-90")}
        />
        <span className="grid min-w-0 gap-1 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] lg:items-center lg:gap-4">
          <span className="min-w-0">
            <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
              <MonoValue value={address} className="text-sm [overflow-wrap:anywhere]" />
              {known !== null && <Badge tone="busy">{t(`known.${known}`)}</Badge>}
            </span>
            {from.length > 0 && <span className="block truncate text-xs text-muted">{from.join(" · ")}</span>}
          </span>
          <span className="min-w-0">
            <span className="block text-sm">{kinds.map((kind) => t(`kinds.${kind}`)).join(" · ")}</span>
            <span className="block truncate text-xs text-muted">
              {targets.length === 0 ? t("noTarget") : targets.map(targetName).join(", ")}
            </span>
          </span>
        </span>
        <span className="text-right">
          <span className="block text-sm tabular-nums">{t("attacks", { count: attacks })}</span>
          <span className="block text-xs text-muted">
            {formatRelativeTime(attacker.lastAt, i18n.language)}
          </span>
        </span>
      </button>
      <div id={id} hidden={!open} className="pb-4 pl-7">
        {known !== null && (
          <FormBanner tone="warning" className="mb-3 max-w-[70ch]">
            {t(`knownWhy.${known}`)}
          </FormBanner>
        )}
        <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-[auto_minmax(0,1fr)]">
          {details
            .filter(({ values }) => values.length > 0)
            .map(({ key, values }) => (
              <div key={key} className="contents">
                <dt className="text-muted">{t(`details.${key}`)}</dt>
                <dd className="grid gap-0.5 font-mono text-xs [overflow-wrap:anywhere]">
                  {values.map((value) => (
                    <span key={value}>{value}</span>
                  ))}
                </dd>
              </div>
            ))}
          <dt className="text-muted">{t("details.period")}</dt>
          <dd>
            {t("details.fromTo", {
              from: formatDateTime(attacker.firstAt, i18n.language),
              to: formatDateTime(attacker.lastAt, i18n.language),
            })}
          </dd>
        </dl>
      </div>
    </li>
  );
}

function Figures({ watch }: { watch: AttackWatch }) {
  const { t } = useTranslation("attack-watch");
  const figures = [
    { key: "attacks", value: watch.attacks },
    { key: "addresses", value: watch.addresses },
    { key: "known", value: watch.knownAddresses },
  ] as const;
  return (
    <dl className="grid grid-cols-2 gap-3 lg:grid-cols-4">
      {figures.map(({ key, value }) => (
        <div key={key} className="grid content-start gap-1 rounded-sm border px-3 py-2">
          <dt className="text-xs text-muted">{t(`figures.${key}`)}</dt>
          <dd className="text-lg font-medium tabular-nums">{value}</dd>
        </div>
      ))}
      <div className="grid content-start gap-1 rounded-sm border px-3 py-2">
        <dt className="text-xs text-muted">{t("figures.trend")}</dt>
        <dd>
          <Sparkline
            values={watch.timeline.map(({ attacks }) => attacks)}
            label={t("figures.trend")}
            valueText={t("attacks", { count: watch.timeline.at(-1)?.attacks ?? 0 })}
          />
        </dd>
      </div>
    </dl>
  );
}

/** How it goes, in one line: whether visits are looked at, and that nobody is kept out by it. */
function StateLine({ watch }: { watch: AttackWatch }) {
  const { t, i18n } = useTranslation("attack-watch");
  const facts = [
    t("nothingBlocked"),
    ...(watch.state === "watching"
      ? [
          watch.lastVisitAt === null
            ? t("noVisitYet")
            : t("lastVisit", { when: formatRelativeTime(watch.lastVisitAt, i18n.language) }),
        ]
      : []),
    `CrowdSec ${watch.engineVersion}`,
  ];
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <Lamp state={lamps[watch.state]} showLabel label={t(`state.${watch.state}`)} />
      <span className="text-sm text-muted">{facts.join(" · ")}</span>
    </div>
  );
}

function Attacks({
  watch,
  period,
  onPeriod,
}: {
  watch: AttackWatch;
  period: Period;
  onPeriod: (period: Period) => void;
}) {
  const { t } = useTranslation("attack-watch");
  return (
    <>
      <Segmented
        label={t("period.label")}
        value={period}
        onChange={onPeriod}
        options={PERIODS.map((value) => ({ value, label: t(`period.${value}`) }))}
      />
      {watch.attacks === 0 ? (
        <EmptyState illustration="no-activity" title={t("none.title")} description={t("none.description")} />
      ) : (
        <>
          <Figures watch={watch} />
          <ul aria-label={t("figures.addresses")} className="border-t">
            {watch.attackers.map((attacker) => (
              <AttackerRow key={attacker.address} attacker={attacker} />
            ))}
          </ul>
          {watch.addresses > watch.attackers.length && (
            <p className="text-sm text-muted">
              {t("more", { shown: watch.attackers.length, total: watch.addresses })}
            </p>
          )}
        </>
      )}
    </>
  );
}

/** What CrowdSec would block on a server. It looks, and blocks nothing. */
export function AttackWatchPage() {
  const node = useServerNode();
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-5 px-4 py-6 md:px-6 lg:px-8">
      <ServerScope />
      <ServerAttacks key={node} node={node} />
    </div>
  );
}

function ServerAttacks({ node }: { node: string | null }) {
  const { t } = useTranslation(["attack-watch", "common"]);
  const queryClient = useQueryClient();
  const follow = useActionFollower();
  const [period, setPeriod] = useState<Period>("7");
  const [asked, setAsked] = useState(false);
  const [stopping, setStopping] = useState(false);
  const {
    data: watch,
    isPending,
    isError,
    error,
    refetch,
  } = useQuery({
    ...attackWatchQuery(node, Number(period)),
    placeholderData: (previous) => previous,
  });
  const refresh = () => queryClient.invalidateQueries({ queryKey: attackWatchKey(node) });

  const turn = async (enabled: boolean) => {
    const words = enabled ? "start" : "stop";
    const action = await switchAttackWatch(node, enabled);
    follow(action.id, {
      success: () => {
        toast.success(t(`${words}.done`));
        void refresh();
      },
      failure: (ended) => {
        toast.error(t(`${words}.failed`), ended.error ?? undefined);
        void refresh();
      },
    });
    await refresh();
  };

  const start = async () => {
    setAsked(true);
    try {
      await turn(true);
    } catch (failure) {
      toast.error(t("start.failed"), errorMessage(failure, t));
    } finally {
      setAsked(false);
    }
  };

  const isOn = watch?.state === "watching" || watch?.state === "failed";
  return (
    <>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="max-w-[60ch]">
          <h2 className="text-md font-medium">{t("title")}</h2>
          <p className="mt-1 text-sm text-muted">{t("description")}</p>
        </div>
        {isOn && <Button onClick={() => setStopping(true)}>{t("stop.action")}</Button>}
      </div>
      {isPending ? (
        <Skeleton className="h-24" />
      ) : isError ? (
        <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />
      ) : watch.state === "off" ? (
        <EmptyState
          illustration="no-activity"
          title={t("off.title")}
          description={t("off.description")}
          action={
            <Button
              variant="primary"
              pending={asked}
              icon={<ShieldAlert aria-hidden="true" className="size-4" />}
              onClick={start}
            >
              {t("start.action")}
            </Button>
          }
        />
      ) : (
        <>
          <StateLine watch={watch} />
          {watch.state === "starting" && <p className="text-sm text-muted">{t("startingHint")}</p>}
          {watch.problem !== null && (
            <FormBanner title={t(`problems.${watch.problem.code}.title`)} className="max-w-[80ch]">
              <p>{t(`problems.${watch.problem.code}.what`)}</p>
              {watch.problem.detail !== null && (
                <p className="mt-1 font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere]">
                  {watch.problem.detail}
                </p>
              )}
            </FormBanner>
          )}
          {watch.addressesCanBeForged && (
            <FormBanner tone="warning" title={t("forged.title")} className="max-w-[80ch]">
              {t("forged.what")}{" "}
              <Link to="/settings/server/general" className="underline underline-offset-2 hover:text-ink">
                {t("forged.link")}
              </Link>
            </FormBanner>
          )}
          {isOn && <Attacks watch={watch} period={period} onPeriod={setPeriod} />}
        </>
      )}
      <ConfirmDialog
        open={stopping}
        onOpenChange={setStopping}
        title={t("stop.title")}
        description={t("stop.description")}
        confirmLabel={t("stop.action")}
        onConfirm={() => turn(false)}
      />
    </>
  );
}
