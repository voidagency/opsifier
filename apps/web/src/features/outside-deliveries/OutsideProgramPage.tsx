import type { OutsideProgram, OutsideSite } from "@opsifier/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useParams } from "@tanstack/react-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { errorMessage } from "../../lib/forms";
import {
  Button,
  ConfirmDialog,
  CopyButton,
  ErrorState,
  MonoValue,
  SectionIntro,
  Skeleton,
  toast,
  useDocumentTitle,
} from "../../ui";
import { outsideSiteQuery, refreshOutsideSites, useLiveOutsideSites } from "../outside-sites/api";
import { outsideDeliveriesApi, siteProgramQuery } from "./api";
import { ProgramForm } from "./ProgramForm";
import { Setup } from "./Setup";

/** The whole program, for a person to read: it is all that can ever be done from here on that server. */
function Text({ program: { text, digest } }: { program: OutsideProgram }) {
  const { t } = useTranslation("outside-deliveries");
  return (
    <section className="grid grid-cols-1 gap-3" aria-label={t("text.title")}>
      <SectionIntro pictogram="logs" title={t("text.title")} />
      <div className="relative">
        <pre
          // biome-ignore lint/a11y/noNoninteractiveTabindex: it scrolls, so the keyboard has to reach it
          tabIndex={0}
          className="max-h-[450px] overflow-auto rounded-sm border bg-raised p-3 pr-10 font-mono text-xs"
        >
          {text}
        </pre>
        <span className="absolute top-1.5 right-1.5">
          <CopyButton value={text} label={t("text.copy")} />
        </span>
      </div>
      <p className="text-xs text-muted">
        {t("text.digest")} <MonoValue value={digest} copy className="wrap-anywhere text-ink" />
        <span className="block">{t("text.digestHint")}</span>
      </p>
    </section>
  );
}

function Removal({
  site: { id, name },
  folder,
  disabledReason,
}: {
  site: OutsideSite;
  folder: string;
  disabledReason: string | undefined;
}) {
  const { t } = useTranslation("outside-deliveries");
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [asking, setAsking] = useState(false);
  const remove = async () => {
    await outsideDeliveriesApi.removeProgram(id);
    // Leaves the page before it has nothing left to show but an empty form.
    await navigate({ to: "/settings/outside-sites/$site", params: { site: id } });
    await refreshOutsideSites(queryClient);
    toast.success(t("remove.done", { name }), t("remove.doneHint"));
  };
  return (
    <section
      className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 border-t pt-4"
      aria-label={t("remove.label")}
    >
      <p className="min-w-0 flex-1 basis-72 text-sm text-muted">{t("remove.about")}</p>
      <Button disabledReason={disabledReason} onClick={() => setAsking(true)}>
        {t("remove.label")}
      </Button>
      <ConfirmDialog
        open={asking}
        onOpenChange={setAsking}
        title={t("remove.title", { name })}
        description={t("remove.hint", { folder })}
        confirmLabel={t("remove.label")}
        onConfirm={remove}
      />
    </section>
  );
}

function Program({ site, program }: { site: OutsideSite; program: OutsideProgram | null }) {
  const { t } = useTranslation(["outside-deliveries", "outside-sites"]);
  // A reading keeps nobody from writing: only what the program is doing has to end as it began.
  const kept = site.atWork === null ? undefined : t("outside-sites:atWork");
  return (
    <>
      <div className="grid gap-1.5">
        <h2 className="text-lg font-medium wrap-anywhere">{t("page.title", { name: site.name })}</h2>
        <p className="max-w-[75ch] text-sm text-muted">{t("page.about")}</p>
      </div>
      <ProgramForm site={site} program={program} disabledReason={kept} />
      {program !== null && (
        <>
          <Setup site={site} program={program} disabledReason={kept} />
          <Text program={program} />
          <Removal site={site} folder={program.folder} disabledReason={kept} />
        </>
      )}
    </>
  );
}

function ProgramOfSite({ id }: { id: string }) {
  const { t } = useTranslation(["outside-deliveries", "common"]);
  const site = useQuery(outsideSiteQuery(id));
  const program = useQuery(siteProgramQuery(id, (site.data?.atWork ?? null) !== null));
  useLiveOutsideSites();
  useDocumentTitle(site.data === undefined ? t("page.label") : t("page.title", { name: site.data.name }));
  // Whether there is such a site is for the first to say: the second answers the same without a program.
  const failed = [site, program].find(({ data, isError }) => data === undefined && isError);
  return (
    <div className="grid max-w-[900px] grid-cols-[minmax(0,1fr)] gap-10 px-4 py-6 md:px-6 lg:px-8">
      {failed !== undefined ? (
        <ErrorState
          message={errorMessage(failed.error, t)}
          onRetry={() => Promise.all([site.refetch(), program.refetch()])}
        />
      ) : site.data === undefined || program.data === undefined ? (
        <>
          <Skeleton className="h-16" />
          <Skeleton className="h-80" />
        </>
      ) : (
        <Program site={site.data} program={program.data} />
      )}
    </div>
  );
}

/** What puts the versions of a site online: written here, read by a person, and run on the site's own server. */
export function OutsideProgramPage() {
  const { site } = useParams({ strict: false }) as { site: string };
  // What is typed on the page of one site is not for another.
  return <ProgramOfSite key={site} id={site} />;
}
