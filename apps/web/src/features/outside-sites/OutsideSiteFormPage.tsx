import { domainHost, type OutsideSite } from "@opsifier/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { errorMessage } from "../../lib/forms";
import {
  Button,
  buttonClass,
  ErrorState,
  Field,
  FormBanner,
  Input,
  SectionIntro,
  Select,
  Skeleton,
  Switch,
  toast,
} from "../../ui";
import { projectsQuery } from "../projects/api";
import { outsideSiteFormQuery, outsideSitesApi, takeOutsideSite } from "./api";
import { Expectations } from "./Expectations";
import { draftOf, newDraft, requestOf } from "./form";
import { MachineInput } from "./Rows";
import { useSiteForm } from "./useSiteForm";

/** Stands for no project in the list, whose choices can't be blank. No project can have this name. */
const NO_PROJECT = "-";

/** The form of a site. Without one, it adds one. */
function SiteForm({ site }: { site: OutsideSite | null }) {
  const { t } = useTranslation(["outside-sites", "common"]);
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const projects = useQuery(projectsQuery);
  const [first] = useState(() => (site === null ? newDraft() : draftOf(site)));
  const { form, problems } = useSiteForm(first, async (draft) => {
    const body = requestOf(draft);
    const saved = await (site === null ? outsideSitesApi.add(body) : outsideSitesApi.save(site.id, body));
    await takeOutsideSite(queryClient, saved);
    toast.success(t(site === null ? "form.added" : "form.saved", { name: saved.name }));
    await navigate({ to: "/settings/outside-sites/$site", params: { site: saved.id } });
  });
  const { host, project, witness, schedule, notify } = form.values;
  const isMoving = site !== null && domainHost.safeParse(host).data !== site.host;
  const names = new Set([
    // Its own is there before the others are known.
    ...(site?.project ? [site.project] : []),
    ...(projects.data?.projects.map(({ name }) => name) ?? []),
  ]);
  return (
    <form onSubmit={form.handleSubmit} noValidate className="grid max-w-[1000px] grid-cols-1 gap-10">
      <section className="grid grid-cols-1 gap-4" aria-label={t("form.site")}>
        <SectionIntro pictogram="domain" title={t("form.site")} />
        <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-2">
          <Field label={t("form.name")} hint={t("form.nameHint")} error={problems.name}>
            <Input {...form.field("name")} placeholder="Shop" autoComplete="off" />
          </Field>
          <Field
            label={t("form.host")}
            hint={t(isMoving ? "form.hostMoves" : "form.hostHint")}
            error={problems.host}
          >
            <MachineInput
              value={host}
              onType={(value) => form.set("host", value)}
              placeholder="www.shop.example"
              inputMode="url"
            />
          </Field>
          <Field label={t("form.project")} hint={t("form.projectHint")} error={problems.project} optional>
            <Select
              value={project === "" ? NO_PROJECT : project}
              onValueChange={(value) => form.set("project", value === NO_PROJECT ? "" : value)}
              options={[
                { value: NO_PROJECT, label: t("form.noProject") },
                ...[...names].map((name) => ({ value: name, label: name })),
              ]}
            />
          </Field>
          <Field
            label={t("form.reference")}
            hint={t("form.referenceHint")}
            error={problems.reference}
            optional
          >
            <Input {...form.field("reference")} autoComplete="off" />
          </Field>
        </div>
      </section>
      <section className="grid grid-cols-1 gap-4" aria-label={t("form.reading")}>
        <SectionIntro pictogram="schedule" title={t("form.reading")} />
        <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-2">
          <Field label={t("form.witness")} hint={t("form.witnessHint")} error={problems.witness}>
            <MachineInput value={witness} onType={(value) => form.set("witness", value)} placeholder="/" />
          </Field>
          <Field label={t("form.schedule")} hint={t("form.scheduleHint")} error={problems.schedule} optional>
            <MachineInput
              value={schedule}
              onType={(value) => form.set("schedule", value)}
              placeholder="0 */6 * * *"
            />
          </Field>
        </div>
        <Switch
          label={t("form.notify")}
          hint={t("form.notifyHint")}
          checked={notify}
          onCheckedChange={(next) => form.set("notify", next)}
        />
      </section>
      <section className="grid grid-cols-1 gap-5" aria-label={t("form.expected")}>
        <SectionIntro pictogram="test" title={t("form.expected")} description={t("form.expectedHint")} />
        <Expectations form={form} problems={problems} />
      </section>
      {form.banner && <FormBanner>{form.banner}</FormBanner>}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" variant="primary" pending={form.pending}>
          {t(site === null ? "add" : "form.save")}
        </Button>
        {site === null ? (
          <Link to="/settings/outside-sites" className={buttonClass("ghost")}>
            {t("common:actions.cancel")}
          </Link>
        ) : (
          <Link
            to="/settings/outside-sites/$site"
            params={{ site: site.id }}
            className={buttonClass("ghost")}
          >
            {t("common:actions.cancel")}
          </Link>
        )}
      </div>
    </form>
  );
}

const PAGE = "grid grid-cols-[minmax(0,1fr)] gap-8 px-4 py-6 md:px-6 lg:px-8";

export function NewOutsideSitePage() {
  const { t } = useTranslation("outside-sites");
  return (
    <div className={PAGE}>
      <h2 className="text-lg font-medium">{t("form.new")}</h2>
      <SiteForm site={null} />
    </div>
  );
}

export function ChangeOutsideSitePage() {
  const { t } = useTranslation(["outside-sites", "common"]);
  const { site } = useParams({ strict: false }) as { site: string };
  const { data, isError, error, refetch } = useQuery(outsideSiteFormQuery(site));
  return (
    <div className={PAGE}>
      {data !== undefined ? (
        <>
          <h2 className="text-lg font-medium wrap-anywhere">{t("change.one", { name: data.name })}</h2>
          <SiteForm key={data.id} site={data} />
        </>
      ) : isError ? (
        <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />
      ) : (
        <>
          <Skeleton className="h-12" />
          <Skeleton className="h-40" />
        </>
      )}
    </div>
  );
}
