import {
  byWeight,
  type OutsideHandover,
  type OutsideLanguage,
  type OutsideSite,
  outsideHandoverPage,
  writeOutsideHandover,
} from "@opsifier/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { Check, Copy, Download, Pencil, ScanSearch, Send, Trash2 } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { Language } from "../../i18n";
import { downloadText, fileNameFor } from "../../lib/download";
import { formatDateTime } from "../../lib/format";
import { errorMessage, useForm } from "../../lib/forms";
import {
  Button,
  buttonClass,
  ConfirmDialog,
  Dialog,
  EmptyState,
  ErrorState,
  Field,
  FormBanner,
  Input,
  Lamp,
  Segmented,
  Skeleton,
  toast,
  useCopy,
  useDocumentTitle,
} from "../../ui";
import { outsideSiteQuery, refreshOutsideSites, useLiveOutsideSites } from "../outside-sites/api";
import { Fact, Facts } from "../outside-sites/Facts";
import { lamps, useBusyReason, useSentence } from "../outside-sites/states";
import { handoverQuery, outsideHandoversApi } from "./api";
import { Document } from "./Document";
import { formatDay, lampOf, standingOf, useStanding } from "./states";
import { useLook } from "./useLook";

interface Props {
  site: OutsideSite;
  handover: OutsideHandover;
}

const today = (): string => {
  const now = new Date();
  return [now.getFullYear(), now.getMonth() + 1, now.getDate()]
    .map((part) => String(part).padStart(2, "0"))
    .join("-");
};

/** Says that it was given to them, and when. Nothing is sent: whoever gives it does so their own way. */
function HandedDialog({ site, handover, onClose }: Props & { onClose: () => void }) {
  const { t } = useTranslation(["outside-handovers", "common"]);
  const queryClient = useQueryClient();
  const form = useForm<{ at: string }>({
    t,
    initialValues: { at: today() },
    validate: ({ at }) =>
      at === "" ? { at: t("handed.noDay") } : at > today() ? { at: t("handed.future") } : {},
    onSubmit: async ({ at }) => {
      await outsideHandoversApi.handOver(site.id, handover.id, {
        at: at === today() ? null : new Date(`${at}T12:00:00`).toISOString(),
      });
      await refreshOutsideSites(queryClient);
      toast.success(t("handed.done", { version: handover.version }));
      onClose();
    },
  });
  return (
    <Dialog
      open
      size="sm"
      onOpenChange={(open) => {
        if (!open && !form.pending) {
          onClose();
        }
      }}
      title={t("handed.title", { version: handover.version })}
      description={t("handed.hint")}
      onSubmit={form.handleSubmit}
      footer={
        <>
          <Button variant="ghost" disabled={form.pending} onClick={onClose}>
            {t("common:actions.cancel")}
          </Button>
          <Button type="submit" variant="primary" pending={form.pending}>
            {t("handed.label")}
          </Button>
        </>
      }
    >
      <div className="grid gap-4">
        {form.banner && <FormBanner>{form.banner}</FormBanner>}
        {handover.signs.length === 0 && <FormBanner tone="warning">{t("handed.noSigns")}</FormBanner>}
        <Field label={t("handed.at")} hint={t("handed.atHint")} error={form.errors.at}>
          <Input {...form.field("at")} type="date" />
        </Field>
      </div>
    </Dialog>
  );
}

function Head({ site, handover }: Props) {
  const { t } = useTranslation("outside-handovers");
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const standing = useStanding();
  const look = useLook();
  const busy = useBusyReason()(site);
  const [open, setOpen] = useState<"handed" | "remove" | null>(null);
  const { id, version, handedAt, late } = handover;
  const remove = async () => {
    await outsideHandoversApi.remove(site.id, id);
    await navigate({ to: "/settings/outside-sites/$site", params: { site: site.id } });
    await refreshOutsideSites(queryClient);
    toast.success(t("remove.done", { version }));
  };
  return (
    <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-4">
      <div className="flex min-w-0 items-start gap-3">
        <Lamp state={lampOf(handover)} size="lg" decorative />
        <div className="min-w-0">
          <h2 className="text-lg font-medium wrap-anywhere">{t("one", { version, name: site.name })}</h2>
          <p className="text-sm wrap-anywhere">
            {standing(handover)}
            {late && <span className="font-medium"> {t("late")}</span>}
          </p>
        </div>
      </div>
      <div className="flex flex-wrap gap-2">
        {handedAt === null ? (
          <Button
            variant="primary"
            icon={<Send aria-hidden="true" className="size-4" />}
            onClick={() => setOpen("handed")}
          >
            {t("handed.label")}
          </Button>
        ) : (
          <Button
            variant="primary"
            icon={<ScanSearch aria-hidden="true" className="size-4" />}
            disabledReason={busy}
            onClick={() => look(site.id)}
          >
            {t("look.label")}
          </Button>
        )}
        <Link
          to="/settings/outside-sites/$site/handovers/$handover/edit"
          params={{ site: site.id, handover: id }}
          className={buttonClass("secondary")}
        >
          <Pencil aria-hidden="true" className="size-4" />
          {t(handedAt === null ? "change.label" : "change.signs")}
        </Link>
        <Button icon={<Trash2 aria-hidden="true" className="size-4" />} onClick={() => setOpen("remove")}>
          {t("remove.label")}
        </Button>
      </div>
      {open === "handed" && <HandedDialog site={site} handover={handover} onClose={() => setOpen(null)} />}
      <ConfirmDialog
        open={open === "remove"}
        onOpenChange={(next) => !next && setOpen(null)}
        title={t("remove.title", { version })}
        description={t("remove.hint")}
        confirmLabel={t("remove.label")}
        onConfirm={remove}
      />
    </div>
  );
}

function Known({ handover }: Pick<Props, "handover">) {
  const { t, i18n } = useTranslation("outside-handovers");
  const { handedAt, handedBy, seen, installedAt, changedBy, changedAt } = handover;
  const when = (at: string) => formatDateTime(at, i18n.language);
  return (
    <Facts>
      <Fact label={t("facts.handed")}>
        {handedAt === null ? t("facts.notYet") : formatDay(handedAt, i18n.language)}
        {handedBy !== null && <span className="block text-xs text-muted">{handedBy}</span>}
      </Fact>
      <Fact label={t("facts.seen")}>{seen === null ? t("facts.never") : when(seen.at)}</Fact>
      <Fact label={t("facts.installed")}>{installedAt === null ? t("facts.never") : when(installedAt)}</Fact>
      <Fact label={t("facts.written")}>
        {when(changedAt)}
        <span className="block text-xs text-muted">{changedBy}</span>
      </Fact>
    </Facts>
  );
}

/** What was looked for, and what the site showed: why it is said to be there, or not. */
function Findings({ handover }: Pick<Props, "handover">) {
  const { t } = useTranslation(["outside-handovers", "outside-sites"]);
  const sentence = useSentence();
  const { signs, seen } = handover;
  if (signs.length === 0) {
    return standingOf(handover) === "installed" ? null : (
      <FormBanner tone="warning">{t("signs.none")}</FormBanner>
    );
  }
  if (seen === null || seen.findings.length === 0) {
    return null;
  }
  return (
    <section aria-label={t("signs.title")} className="grid grid-cols-1 gap-2">
      <h3 className="font-medium">{t("signs.title")}</h3>
      <ul className="border-t">
        {byWeight(seen.findings).map((finding) => (
          <li key={finding.key} className="flex items-start gap-2.5 border-b py-2 text-sm">
            <Lamp
              state={lamps[finding.state]}
              label={t(`outside-sites:states.${finding.state}`)}
              still
              className="mt-0.5"
            />
            <span className="min-w-0 wrap-anywhere">{sentence(finding)}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** What to give them, in their language, in the form they want it. */
function ToGive({ site, handover }: Props) {
  const { t, i18n } = useTranslation("outside-handovers");
  const [language, setLanguage] = useState<OutsideLanguage>(i18n.language as Language);
  const text = writeOutsideHandover(site, handover, language);
  const { copied, copy } = useCopy(text);
  const download = (ending: "html" | "md") =>
    ending === "html"
      ? downloadText(
          fileNameFor([site.name, handover.version], "html"),
          outsideHandoverPage(site, handover, language),
          "text/html",
        )
      : downloadText(fileNameFor([site.name, handover.version], "md"), text, "text/markdown");
  return (
    <section aria-label={t("document.title")} className="grid grid-cols-1 gap-4">
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <div className="min-w-0 flex-1 basis-72">
          <h3 className="font-medium">{t("document.title")}</h3>
          <p className="text-xs text-muted">{t("document.about")}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Segmented
            label={t("document.language")}
            value={language}
            onChange={setLanguage}
            options={[
              { value: "en", label: "English" },
              { value: "fr", label: "Français" },
            ]}
          />
          <Button
            size="sm"
            icon={<Download aria-hidden="true" className="size-3.5" />}
            onClick={() => download("html")}
          >
            {t("document.page")}
          </Button>
          <Button
            size="sm"
            icon={<Download aria-hidden="true" className="size-3.5" />}
            onClick={() => download("md")}
          >
            {t("document.text")}
          </Button>
          <Button
            size="sm"
            icon={
              copied ? (
                <Check aria-hidden="true" className="size-3.5" />
              ) : (
                <Copy aria-hidden="true" className="size-3.5" />
              )
            }
            onClick={copy}
          >
            {t(copied ? "document.copied" : "document.copy")}
          </Button>
        </div>
      </div>
      <Document site={site} handover={handover} language={language} />
    </section>
  );
}

function Handover({ siteId, id }: { siteId: string; id: string }) {
  const { t } = useTranslation(["outside-handovers", "common"]);
  const site = useQuery(outsideSiteQuery(siteId));
  const handover = useQuery(handoverQuery(siteId, id));
  useLiveOutsideSites();
  useDocumentTitle(handover.data?.version ?? t("title"));
  const failed = [site, handover].find(({ isError, data }) => isError && data === undefined);
  return (
    <div className="grid max-w-[1100px] grid-cols-[minmax(0,1fr)] gap-6 px-4 py-6 md:px-6 lg:px-8">
      {failed !== undefined ? (
        <ErrorState message={errorMessage(failed.error, t)} onRetry={() => failed.refetch()} />
      ) : site.data === undefined || handover.data === undefined ? (
        <>
          <Skeleton className="h-16" />
          <Skeleton className="h-40" />
        </>
      ) : handover.data === null ? (
        <EmptyState illustration="no-activity" title={t("gone")} />
      ) : (
        <>
          <Head site={site.data} handover={handover.data} />
          <Known handover={handover.data} />
          <Findings handover={handover.data} />
          <ToGive site={site.data} handover={handover.data} />
        </>
      )}
    </div>
  );
}

/** One version that somebody else installs: whether it is online, and what they were given. */
export function HandoverPage() {
  const { site, handover } = useParams({ strict: false }) as { site: string; handover: string };
  return <Handover key={`${site} ${handover}`} siteId={site} id={handover} />;
}
