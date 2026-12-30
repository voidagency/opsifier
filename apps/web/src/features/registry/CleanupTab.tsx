import type { RegistryCleanup, RegistryCleanupRun, RegistryCleanupSettings } from "@opsifier/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { isApiError } from "../../lib/api";
import { formatBytes, formatDateTime } from "../../lib/format";
import { errorMessage } from "../../lib/forms";
import {
  Button,
  ConfirmDialog,
  ErrorState,
  FormBanner,
  Lamp,
  RetentionSummary,
  SectionIntro,
  Skeleton,
  toast,
} from "../../ui";
import { useProjectRole } from "../auth/identity";
import { useActionFollower } from "../services/ActionFollower";
import { useServiceParams } from "../services/api";
import { cleanupPreviewQuery, cleanupQuery, registryApi, registryKey } from "./api";
import { CleanupList, StillReading } from "./CleanupList";
import { RuleList, RulesForm } from "./CleanupRules";
import { type CleanupProblems, draftOf, isSame, readDraft } from "./cleanup-values";

const PAGE = "px-4 py-6 md:px-6 lg:px-8";

/** What came of the last time, in one sentence. */
function LastRun({ run }: { run: RegistryCleanupRun }) {
  const { t, i18n } = useTranslation("registry");
  const { outcome, versions, untagged, freedBytes, silent } = run;
  const when = formatDateTime(run.at, i18n.language);
  const said =
    outcome === "cleaned"
      ? t(untagged > 0 ? "cleanup.last.cleanedAll" : "cleanup.last.cleaned", {
          when,
          count: versions + untagged,
          untagged,
          size: formatBytes(freedBytes),
        })
      : outcome === "skipped" && silent.count > 0
        ? silent.names.length > 0
          ? t("cleanup.last.silent", { when, servers: silent.names.join(", "), count: silent.count })
          : t("cleanup.last.silentUnnamed", { when, count: silent.count })
        : outcome === "stopped"
          ? null
          : t(`cleanup.last.${outcome}`, { when });
  return said === null ? null : <p>{said}</p>;
}

function CleanupState({ cleanup, mayChange }: { cleanup: RegistryCleanup; mayChange: boolean }) {
  const { t, i18n } = useTranslation("registry");
  const { project, service } = useServiceParams();
  const queryClient = useQueryClient();
  const [stopping, setStopping] = useState(false);
  const { state, accepted, nextAt, last, skippedDays } = cleanup;
  const { versions, untagged } = last ?? { versions: 0, untagged: 0 };
  const day = (at: string) => formatDateTime(at, i18n.language);
  return (
    <section className="grid gap-3">
      {state === "stopped" && (
        <FormBanner
          tone="warning"
          title={t("cleanup.stopped.title", {
            when: last === null ? "" : day(last.at),
          })}
        >
          {t(untagged > 0 ? "cleanup.stopped.whatAll" : "cleanup.stopped.what", {
            count: versions + untagged,
            untagged,
          })}
        </FormBanner>
      )}
      {skippedDays > 1 && state === "on" && (
        <FormBanner tone="warning" title={t("cleanup.skipped.title", { count: skippedDays })}>
          {t("cleanup.skipped.what")}
        </FormBanner>
      )}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="grid gap-1 text-sm">
          <Lamp
            state={state === "on" ? "running" : state === "off" ? "stopped" : "degraded"}
            label={t(`cleanup.state.${state}`)}
            showLabel
          />
          <div className="grid gap-0.5 pl-4.5 text-muted">
            {nextAt !== null && <p>{t("cleanup.next", { when: day(nextAt) })}</p>}
            {accepted !== null && (
              <p>
                {accepted.by === null
                  ? t("cleanup.accepted", { when: day(accepted.at) })
                  : t("cleanup.acceptedBy", { who: accepted.by, when: day(accepted.at) })}
              </p>
            )}
            {last !== null && <LastRun run={last} />}
          </div>
        </div>
        {mayChange && state === "on" && (
          <Button onClick={() => setStopping(true)}>{t("cleanup.stop.action")}</Button>
        )}
      </div>
      <ConfirmDialog
        open={stopping}
        onOpenChange={setStopping}
        tone="primary"
        title={t("cleanup.stop.title")}
        description={t("cleanup.stop.description")}
        confirmLabel={t("cleanup.stop.confirm")}
        onConfirm={async () => {
          await registryApi.stopCleanup(project, service);
          await queryClient.invalidateQueries({ queryKey: cleanupQuery(project, service).queryKey });
          toast.success(t("cleanup.stop.done"));
        }}
      />
    </section>
  );
}

/** Writing the rules, seeing what they take away, and agreeing to it: in that order and no other. */
function CleanupEditor({ saved }: { saved: RegistryCleanup }) {
  const { t } = useTranslation(["registry", "common"]);
  const { project, service } = useServiceParams();
  const queryClient = useQueryClient();
  const follow = useActionFollower();
  const [draft, setDraft] = useState(() => draftOf(saved));
  const [problems, setProblems] = useState<CleanupProblems | null>(null);
  const [asked, setAsked] = useState<{ settings: RegistryCleanupSettings; look: number } | null>(null);
  const [agreeing, setAgreeing] = useState(false);
  const [saving, setSaving] = useState(false);

  const preview = useQuery({
    ...cleanupPreviewQuery(project, service, asked ?? { settings: saved, look: 0 }),
    enabled: asked !== null,
  });
  const read = readDraft(draft);
  const settings = "settings" in read ? read.settings : null;
  const isSaved = settings !== null && isSame(settings, saved);
  const outdated = asked !== null && (settings === null || !isSame(settings, asked.settings));
  const refresh = () => queryClient.invalidateQueries({ queryKey: cleanupQuery(project, service).queryKey });

  /** What is typed, or null with what is wrong in it shown. */
  const typed = (): RegistryCleanupSettings | null => {
    setProblems("problems" in read ? read.problems : null);
    return settings;
  };
  const look = () => {
    const wanted = typed();
    if (wanted !== null) {
      setAsked({ settings: wanted, look: (asked?.look ?? 0) + 1 });
    }
  };
  const save = async () => {
    const wanted = typed();
    if (wanted === null) {
      return;
    }
    setSaving(true);
    try {
      await registryApi.saveCleanup(project, service, wanted);
      await refresh();
      toast.success(t("cleanup.saved"));
    } catch (error) {
      toast.error(t("cleanup.notSaved"), errorMessage(error, t));
    } finally {
      setSaving(false);
    }
  };

  const list = preview.data?.status === "ready" ? preview.data : null;
  const agree = async () => {
    if (asked === null || list === null || list.id === null) {
      return;
    }
    if (!isSame(asked.settings, saved)) {
      await registryApi.saveCleanup(project, service, asked.settings);
    }
    try {
      const action = await registryApi.acceptCleanup(project, service, list.id);
      follow(action.id, {
        success: () => {
          toast.success(t("cleanup.agree.done"));
          void queryClient.invalidateQueries({ queryKey: registryKey(project, service) });
        },
        failure: (ended) => {
          toast.error(t("cleanup.agree.failed"), ended.error ?? undefined);
          void refresh();
        },
      });
      setAsked(null);
    } catch (error) {
      if (isApiError(error) && error.code === "registry_cleanup_outdated") {
        // The new list is there by the time its reason has been read.
        setAsked({ ...asked, look: asked.look + 1 });
      }
      throw error;
    } finally {
      await refresh();
    }
  };

  const change = (next: typeof draft) => {
    setDraft(next);
    setProblems(null);
  };
  const untagged = list?.untagged.leavingTotal ?? 0;
  const leaving = (list?.leavingTotal ?? 0) + untagged;
  const nothing = list !== null && leaving === 0;
  /** They go by these rules every night as it is, and none of them has anything to take away today. */
  const settled = nothing && saved.state === "on" && asked !== null && isSame(asked.settings, saved);
  return (
    <>
      <RulesForm draft={draft} problems={problems} onChange={change} />
      <div className="flex flex-wrap items-center gap-3">
        <Button
          variant="primary"
          pending={asked !== null && !outdated && preview.isFetching && list === null}
          disabledReason={
            draft.rules.length === 0 && draft.untagged === "always" ? t("cleanup.look.noRule") : undefined
          }
          onClick={look}
        >
          {t("cleanup.look.action")}
        </Button>
        {!isSaved && (
          <Button variant="ghost" pending={saving} onClick={save}>
            {t("cleanup.save")}
          </Button>
        )}
        <span className="text-sm text-muted">{t("cleanup.look.hint")}</span>
      </div>
      {asked !== null && (
        <section className="grid gap-4 border-t pt-6">
          <h3 className="eyebrow">{t("cleanup.list.title")}</h3>
          {preview.isError ? (
            <ErrorState message={errorMessage(preview.error, t)} onRetry={look} />
          ) : preview.data === undefined ? (
            <StillReading status="reading" read={0} total={null} />
          ) : preview.data.status === "reading" ? (
            <StillReading {...preview.data} />
          ) : (
            <CleanupList list={preview.data} settings={asked.settings}>
              <div className="flex flex-wrap items-center gap-3">
                {outdated || settled ? (
                  <p className="text-sm">{t(outdated ? "cleanup.agree.changed" : "cleanup.agree.already")}</p>
                ) : (
                  <Button
                    variant={nothing ? "primary" : "danger"}
                    disabledReason={preview.data.id === null ? t("cleanup.agree.silent") : undefined}
                    onClick={() => setAgreeing(true)}
                  >
                    {nothing
                      ? t("cleanup.agree.nights")
                      : t(untagged > 0 ? "cleanup.agree.actionAll" : "cleanup.agree.action", {
                          count: leaving,
                        })}
                  </Button>
                )}
              </div>
            </CleanupList>
          )}
        </section>
      )}
      <ConfirmDialog
        open={agreeing}
        onOpenChange={setAgreeing}
        tone={nothing ? "primary" : "danger"}
        title={
          nothing
            ? t("cleanup.agree.nightsTitle")
            : t(untagged > 0 ? "cleanup.agree.titleAll" : "cleanup.agree.title", { count: leaving })
        }
        description={t("cleanup.agree.description")}
        confirmLabel={nothing ? t("cleanup.agree.nightsConfirm") : t("cleanup.agree.confirm")}
        {...(nothing ? {} : { confirmText: service })}
        onConfirm={agree}
      >
        {!nothing && (
          <div className="grid gap-3">
            <RetentionSummary removed={t("cleanup.agree.removed")} kept={t("cleanup.agree.kept")} />
            <p className="text-sm text-muted">{t("cleanup.agree.outside")}</p>
          </div>
        )}
      </ConfirmDialog>
    </>
  );
}

/** Which versions leave by themselves, and when. Everybody in the project sees it. */
export function CleanupTab() {
  const { t } = useTranslation(["registry", "common"]);
  const { project, service } = useServiceParams();
  const role = useProjectRole(project);
  const { data, isError, error, refetch } = useQuery(cleanupQuery(project, service));
  const mayChange = role === "admin" || role === "maintainer";
  return (
    <div className={PAGE}>
      {data === undefined || role === null ? (
        isError ? (
          <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />
        ) : (
          <Skeleton className="h-32 max-w-[1100px]" />
        )
      ) : (
        <div className="grid max-w-[1100px] grid-cols-[minmax(0,1fr)] gap-6">
          <SectionIntro
            pictogram="schedule"
            title={t("cleanup.title")}
            description={t("cleanup.description")}
          />
          <CleanupState cleanup={data} mayChange={mayChange} />
          {mayChange ? <CleanupEditor saved={data} /> : <RuleList settings={data} />}
          {!mayChange && <p className="text-sm text-muted">{t("cleanup.reserved")}</p>}
        </div>
      )}
    </div>
  );
}
