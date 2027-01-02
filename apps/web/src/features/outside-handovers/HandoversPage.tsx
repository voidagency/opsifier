import {
  type OutsideHandoverSettings,
  type OutsideHandoverTable,
  outsideHandoverCsv,
  outsideHandoverSettings,
} from "@opsifier/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Download, ScanSearch } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { Language } from "../../i18n";
import { downloadCsv, fileNameFor } from "../../lib/download";
import { formatDateTime } from "../../lib/format";
import { errorMessage, schemaErrors, useForm } from "../../lib/forms";
import {
  Button,
  EmptyState,
  ErrorState,
  Field,
  FormBanner,
  Input,
  Lamp,
  SectionIntro,
  Segmented,
  Skeleton,
  Table,
  TBody,
  TD,
  TH,
  THead,
  TR,
  toast,
} from "../../ui";
import { refreshOutsideSites, useLiveOutsideSites } from "../outside-sites/api";
import { handoverTableQuery, outsideHandoversApi } from "./api";
import { formatDay, lampOf, useStanding } from "./states";
import { useLook } from "./useLook";

type Row = OutsideHandoverTable["handovers"][number];

function HandoverRow({ one }: { one: Row }) {
  const { t, i18n } = useTranslation("outside-handovers");
  const standing = useStanding();
  const { id, site, version, reference, handedAt, seen, late } = one;
  return (
    <TR>
      <TD className="min-w-40">
        <Link
          to="/settings/outside-sites/$site"
          params={{ site: site.id }}
          className="font-medium wrap-anywhere hover:underline"
        >
          {site.name}
        </Link>
        <span className="block font-mono text-xs text-muted wrap-anywhere">{site.host}</span>
      </TD>
      <TD>
        <Link
          to="/settings/outside-sites/$site/handovers/$handover"
          params={{ site: site.id, handover: id }}
          className="font-mono wrap-anywhere hover:underline"
        >
          {version}
        </Link>
        {reference !== null && <span className="block text-xs text-muted">{reference}</span>}
      </TD>
      <TD className="min-w-56">
        <span className="flex items-start gap-2">
          <Lamp state={lampOf(one)} decorative still className="mt-0.5" />
          <span className="min-w-0 wrap-anywhere whitespace-normal">
            {standing(one)}
            {late && <span className="font-medium"> {t("late")}</span>}
          </span>
        </span>
      </TD>
      <TD>{handedAt === null ? null : formatDay(handedAt, i18n.language)}</TD>
      <TD>{seen === null ? t("facts.never") : formatDateTime(seen.at, i18n.language)}</TD>
    </TR>
  );
}

function Handed({ handovers }: Pick<OutsideHandoverTable, "handovers">) {
  const { t, i18n } = useTranslation("outside-handovers");
  const [shows, setShows] = useState<"all" | "late">("all");
  const late = handovers.filter((one) => one.late);
  const shown = shows === "late" ? late : handovers;
  const download = () =>
    downloadCsv(fileNameFor([t("title")]), outsideHandoverCsv(shown, i18n.language as Language));
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Segmented
          label={t("table.shows")}
          value={shows}
          onChange={setShows}
          options={[
            { value: "all", label: t("table.all", { count: handovers.length }) },
            { value: "late", label: t("table.late", { count: late.length }) },
          ]}
        />
        <Button
          size="sm"
          icon={<Download aria-hidden="true" className="size-3.5" />}
          disabledReason={shown.length === 0 ? t("table.none") : undefined}
          onClick={download}
        >
          {t("table.download")}
        </Button>
      </div>
      {shown.length === 0 ? (
        <p className="text-sm text-muted">{t("table.none")}</p>
      ) : (
        <Table>
          <THead>
            <TR>
              {["site", "version", "standing", "handed", "seen"].map((name) => (
                <TH key={name}>{t(`table.${name}`)}</TH>
              ))}
            </TR>
          </THead>
          <TBody>
            {shown.map((one) => (
              <HandoverRow key={one.id} one={one} />
            ))}
          </TBody>
        </Table>
      )}
    </div>
  );
}

const numberOf = (text: string): number => (text.trim() === "" ? Number.NaN : Number(text));

/** When all of them are looked for by the panel itself, and after how long one is late. */
function EachMonth({ settings, nextAt }: Pick<OutsideHandoverTable, "settings" | "nextAt">) {
  const { t, i18n } = useTranslation(["outside-handovers", "common"]);
  const queryClient = useQueryClient();
  const requestOf = ({ day, days }: { day: string; days: string }): OutsideHandoverSettings => ({
    day: day.trim() === "" ? null : numberOf(day),
    days: numberOf(days),
  });
  const form = useForm<{ day: string; days: string }>({
    t,
    initialValues: { day: settings.day === null ? "" : String(settings.day), days: String(settings.days) },
    validate: (draft) =>
      schemaErrors(outsideHandoverSettings, requestOf(draft), {
        day: t("month.dayWrong"),
        days: t("month.daysWrong"),
      }),
    onSubmit: async (draft) => {
      queryClient.setQueryData(
        handoverTableQuery.queryKey,
        await outsideHandoversApi.settle(requestOf(draft)),
      );
      await refreshOutsideSites(queryClient);
      toast.success(t("month.saved"));
    },
  });
  return (
    <form
      onSubmit={form.handleSubmit}
      noValidate
      className="grid max-w-[800px] grid-cols-1 gap-4"
      aria-label={t("month.title")}
    >
      <SectionIntro pictogram="schedule" title={t("month.title")} description={t("month.about")} />
      <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-2">
        <Field label={t("month.day")} hint={t("month.dayHint")} error={form.errors.day} optional>
          <Input {...form.field("day")} mono inputMode="numeric" className="max-w-24" />
        </Field>
        <Field label={t("month.days")} hint={t("month.daysHint")} error={form.errors.days}>
          <Input {...form.field("days")} mono inputMode="numeric" className="max-w-24" />
        </Field>
      </div>
      <p className="text-sm text-muted">
        {nextAt === null ? t("month.off") : t("month.next", { when: formatDateTime(nextAt, i18n.language) })}
      </p>
      {form.banner && <FormBanner>{form.banner}</FormBanner>}
      <div>
        <Button type="submit" pending={form.pending}>
          {t("form.save")}
        </Button>
      </div>
    </form>
  );
}

/** What every site was handed for somebody else to install, and whether it is online. */
export function HandoversPage() {
  const { t } = useTranslation(["outside-handovers", "common"]);
  const { data, isError, error, refetch } = useQuery(handoverTableQuery);
  const look = useLook();
  useLiveOutsideSites();
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-8 px-4 py-6 md:px-6 lg:px-8">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <SectionIntro pictogram="deployment" title={t("title")} description={t("table.about")} />
        {data !== undefined && data.handovers.length > 0 && (
          <Button
            variant="primary"
            icon={<ScanSearch aria-hidden="true" className="size-4" />}
            pending={data.looking !== null}
            onClick={() => look(null)}
          >
            {t("look.all")}
          </Button>
        )}
      </div>
      {data === undefined ? (
        isError ? (
          <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />
        ) : (
          <Skeleton className="h-40" />
        )
      ) : (
        <>
          {data.handovers.length === 0 ? (
            <EmptyState
              illustration="no-activity"
              title={t("table.emptyTitle")}
              description={t("table.emptyHint")}
            />
          ) : (
            <Handed handovers={data.handovers} />
          )}
          <EachMonth settings={data.settings} nextAt={data.nextAt} />
        </>
      )}
    </div>
  );
}
