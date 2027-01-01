import {
  type SaveStudioSiteRequest,
  type StudioAppDetail,
  type StudioFolder,
  type StudioSite,
  studioSite,
} from "@opsifier/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import type { ChangeEvent } from "react";
import { useTranslation } from "react-i18next";
import { type FieldErrors, useForm } from "../../lib/forms";
import { Button, Checkbox, Dialog, Field, FormBanner, Input, Select, Textarea, toast } from "../../ui";
import { projectQuery } from "../projects/api";
import { studioApi, studioAppName, studioKey } from "./api";

/** The names the API gives what a site reads, which its form goes by, and one of the form's own: `site.base`. */
type SiteField = `site.${"base" | "folders" | "refresh" | "php" | "shows" | "port" | "host"}`;
export type SiteValues = Record<SiteField, string>;

const ARROW = "->";
/** The list's word for the site itself: a service's name never starts with a dash. */
const ITSELF = "-";

/** The folder of the site's image that the repository stands for, as its folders tell. Null when none does. */
function baseOf(folders: readonly StudioFolder[]): string | null {
  for (const { from, to } of folders) {
    if (from === "") {
      return to;
    }
    if (to.endsWith(`/${from}`)) {
      return to.slice(0, -from.length - 1) || "/";
    }
  }
  return null;
}

const under = (base: string, folder: string): string =>
  folder === "" ? base : `${base === "/" ? "" : base}/${folder}`;

/** One line for each folder: where it goes is only said when it is somewhere else than in the repository. */
const linesOf = (folders: readonly StudioFolder[], base: string | null): string =>
  folders
    .map(({ from, to }) =>
      base !== null && to === under(base, from) ? from || "." : `${from || "."} ${ARROW} ${to}`,
    )
    .join("\n");

export const siteValues = (site: StudioSite | null): SiteValues => {
  const base = site === null ? null : baseOf(site.folders);
  return {
    "site.base": base ?? "",
    "site.folders": site === null ? "" : linesOf(site.folders, base),
    "site.refresh": site?.refresh ?? "",
    "site.php": site === null || site.php ? "yes" : "",
    "site.shows": site?.shows?.service ?? ITSELF,
    "site.port": String(site?.shows?.port ?? ""),
    "site.host": site?.host ?? "",
  };
};

const trimmed = (path: string): string => path.trim().replace(/^\.?\/+|\/+$/g, "");

/** What the lines stand for. A line without its place needs the base, and is null when there is none. */
function foldersOf(lines: string, base: string): Array<{ from: string; to: string | null }> {
  const root = base.trim() === "/" ? "/" : base.trim().replace(/\/+$/, "");
  return lines
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => {
      const [from = "", to] = line.split(ARROW);
      const folder = trimmed(from) === "." ? "" : trimmed(from);
      return { from: folder, to: to?.trim() ?? (root === "" ? null : under(root, folder)) };
    });
}

/** What the values stand for, or why each field that can't be read is refused. */
export function readSite(
  values: SiteValues,
  t: TFunction,
): { site: SaveStudioSiteRequest["site"]; errors: null } | { site: null; errors: FieldErrors<SiteField> } {
  const errors: FieldErrors<SiteField> = {};
  const refuse = (field: SiteField) => {
    errors[field] = t(`studio:siteFields.errors.${field.slice("site.".length)}`);
  };
  const folders = foldersOf(values["site.folders"], values["site.base"]);
  const { shape } = studioSite;
  if (folders.some(({ to }) => to === null)) {
    refuse("site.base");
  } else if (!shape.folders.safeParse(folders).success) {
    refuse("site.folders");
  }
  const refresh = values["site.refresh"].trim() === "" ? null : values["site.refresh"];
  if (!shape.refresh.safeParse(refresh).success) {
    refuse("site.refresh");
  }
  const shows =
    values["site.shows"] === ITSELF
      ? null
      : { service: values["site.shows"], port: Number(values["site.port"]) };
  if (!shape.shows.safeParse(shows).success) {
    refuse("site.port");
  }
  const host = values["site.host"].trim() === "" ? null : values["site.host"];
  if (!shape.host.safeParse(host).success) {
    refuse("site.host");
  }
  return Object.keys(errors).length > 0
    ? { site: null, errors }
    : {
        site: {
          folders: folders.map(({ from, to }) => ({ from, to: to ?? "" })),
          refresh,
          php: values["site.php"] !== "",
          shows,
          host,
        },
        errors: null,
      };
}

/** What a form of these fields gives them: a part of what `useForm` answers. */
interface SiteForm {
  values: SiteValues;
  errors: FieldErrors<SiteField>;
  set: (name: SiteField, value: string) => void;
}

/** Another service of the copy, which people may see the site through. */
export interface Beside {
  service: string;
  /** The port it answers on, when it is known. */
  port: number | null;
}

/** The fields that say what a site reads of the repository, for a form that may have others. */
export function SiteFields({ values, errors, set, beside }: SiteForm & { beside: readonly Beside[] }) {
  const { t } = useTranslation("studio");
  const text = (name: Exclude<SiteField, "site.php" | "site.shows">) => ({
    name,
    value: values[name],
    onChange: (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
      set(name, event.currentTarget.value),
    autoComplete: "off",
    spellCheck: false,
  });
  const shows = values["site.shows"];
  return (
    <div className="grid gap-4">
      <Field label={t("siteFields.base")} hint={t("siteFields.baseHint")} error={errors["site.base"]}>
        <Input {...text("site.base")} mono placeholder="/var/www/html" />
      </Field>
      <Field
        label={t("siteFields.folders")}
        hint={t("siteFields.foldersHint")}
        error={errors["site.folders"]}
      >
        <Textarea {...text("site.folders")} mono rows={3} placeholder={"themes\nmodules/custom"} />
      </Field>
      <Field
        label={t("siteFields.refresh")}
        hint={t("siteFields.refreshHint")}
        error={errors["site.refresh"]}
        optional
      >
        <Input {...text("site.refresh")} mono placeholder="rm -rf var/cache/*" />
      </Field>
      <Checkbox
        label={t("siteFields.php")}
        hint={t("siteFields.phpHint")}
        checked={values["site.php"] !== ""}
        onChange={(event) => set("site.php", event.currentTarget.checked ? "yes" : "")}
      />
      <div className="grid items-start gap-4 sm:grid-cols-2">
        <Field label={t("siteFields.shows")} hint={t("siteFields.showsHint")} error={errors["site.shows"]}>
          <Select
            value={shows}
            onValueChange={(service) => {
              set("site.shows", service);
              set("site.port", String(beside.find((one) => one.service === service)?.port ?? ""));
            }}
            options={[
              { value: ITSELF, label: t("siteFields.itself") },
              ...beside.map(({ service }) => ({ value: service, label: service })),
            ]}
          />
        </Field>
        {shows !== ITSELF && (
          <Field label={t("siteFields.port")} hint={t("siteFields.portHint")} error={errors["site.port"]}>
            <Input {...text("site.port")} mono inputMode="numeric" placeholder="3000" />
          </Field>
        )}
        <Field
          label={t("setupFields.host")}
          hint={t("setupFields.hostHint")}
          error={errors["site.host"]}
          optional
        >
          <Input {...text("site.host")} mono placeholder="www.example.com" />
        </Field>
      </div>
    </div>
  );
}

/** Changes what a site reads of its project: it is deployed again at once when it runs. */
export function SiteDialog({
  app,
  site,
  onClose,
}: {
  app: StudioAppDetail;
  site: StudioSite;
  onClose: () => void;
}) {
  const { t } = useTranslation(["studio", "common"]);
  const queryClient = useQueryClient();
  const project = useQuery(projectQuery(site.project));
  const names = new Set(
    (project.data?.services ?? [])
      .filter(({ name, type }) => type === "app" && name !== site.service && name !== app.service)
      .map(({ name }) => name),
  );
  if (site.shows !== null) {
    names.add(site.shows.service);
  }
  const form = useForm<SiteValues>({
    t,
    initialValues: siteValues(site),
    validate: (values) => readSite(values, t).errors ?? {},
    onSubmit: async (values) => {
      const read = readSite(values, t);
      if (read.site === null) {
        return;
      }
      await studioApi.saveSite(app.project, app.service, { site: read.site });
      await queryClient.invalidateQueries({ queryKey: studioKey });
      toast.success(t("siteFields.saved", { name: studioAppName(app) }));
      onClose();
    },
  });
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && !form.pending && onClose()}
      title={t("siteFields.title")}
      description={t("siteFields.description", { site: `${site.project}/${site.service}` })}
      onSubmit={form.handleSubmit}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={form.pending}>
            {t("common:actions.cancel")}
          </Button>
          <Button type="submit" variant="primary" pending={form.pending}>
            {t("siteFields.submit")}
          </Button>
        </>
      }
    >
      <div className="grid gap-4">
        {form.banner && <FormBanner>{form.banner}</FormBanner>}
        <SiteFields
          values={form.values}
          errors={form.errors}
          set={form.set}
          beside={[...names].sort().map((service) => ({ service, port: null }))}
        />
      </div>
    </Dialog>
  );
}
