import {
  MAX_TEST_PATHS,
  type ServiceTests,
  type SiteTestSettings,
  siteTestSettings,
} from "@opsifier/contract";
import { useQueryClient } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { useTranslation } from "react-i18next";
import { schemaErrors, useForm } from "../../../../lib/forms";
import { Button, Field, FormBanner, Input, SectionIntro, Switch, Textarea, toast } from "../../../../ui";
import { testsApi, testsKey } from "./api";

interface SettingsForm extends Record<string, unknown> {
  paths: string;
  suiteFolder: string;
  afterDeploy: boolean;
}

/** Pages offered at a time, of those the site's first page links to. */
const MAX_OFFERED = 8;

export const linesOf = (text: string): string[] =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

const toSettings = ({ paths, suiteFolder, afterDeploy }: SettingsForm): SiteTestSettings => ({
  paths: linesOf(paths),
  suiteFolder: suiteFolder.trim() === "" ? null : suiteFolder.trim(),
  afterDeploy,
});

const toForm = ({ paths, suiteFolder, afterDeploy }: SiteTestSettings): SettingsForm => ({
  paths: paths.join("\n"),
  suiteFolder: suiteFolder ?? "",
  afterDeploy,
});

/** Which pages a check opens, and when the panel checks them by itself. */
export function TestSettings({
  project,
  service,
  tests,
  links,
  disabledReason,
}: {
  project: string;
  service: string;
  tests: ServiceTests;
  /** Other pages the last check saw links to. */
  links: readonly string[];
  disabledReason: string | undefined;
}) {
  const { t } = useTranslation(["service-tests", "common"]);
  const queryClient = useQueryClient();
  const form = useForm<SettingsForm>({
    t,
    initialValues: toForm(tests.settings),
    validate: (values) =>
      schemaErrors<"paths" | "suiteFolder">(siteTestSettings, toSettings(values), {
        paths: t("settings.pathsError", { count: MAX_TEST_PATHS }),
        suiteFolder: t("settings.suiteFolderError"),
      }),
    onSubmit: async (values) => {
      const saved = await testsApi.save(project, service, toSettings(values));
      form.reset(toForm(saved));
      await queryClient.invalidateQueries({ queryKey: testsKey(project, service), exact: true });
      toast.success(t("settings.saved"));
    },
  });
  const paths = linesOf(form.values.paths);
  const offered = links.filter((path) => !paths.includes(path)).slice(0, MAX_OFFERED);

  return (
    <section className="grid gap-x-10 gap-y-4 lg:grid-cols-[minmax(0,260px)_minmax(0,520px)]">
      <SectionIntro
        pictogram="settings"
        title={t("settings.title")}
        description={t("settings.description")}
      />
      <form onSubmit={form.handleSubmit} noValidate className="grid gap-4">
        {form.banner && <FormBanner>{form.banner}</FormBanner>}
        <Field
          label={t("settings.paths")}
          hint={t("settings.pathsHint", { count: MAX_TEST_PATHS })}
          error={form.errors.paths}
        >
          <Textarea
            {...form.field("paths")}
            mono
            rows={Math.min(Math.max(paths.length + 1, 4), 12)}
            spellCheck={false}
            autoCapitalize="off"
          />
        </Field>
        {offered.length > 0 && (
          <div className="grid gap-1.5">
            <p className="text-xs text-muted">{t("settings.links")}</p>
            <ul className="flex flex-wrap gap-1.5">
              {offered.map((path) => (
                <li key={path}>
                  <Button
                    size="sm"
                    icon={<Plus aria-hidden="true" className="size-3" />}
                    aria-label={t("settings.addLink", { path })}
                    onClick={() => form.set("paths", [...paths, path].join("\n"))}
                    className="max-w-full font-mono"
                  >
                    <span className="truncate">{path}</span>
                  </Button>
                </li>
              ))}
            </ul>
          </div>
        )}
        {tests.hasWorkspace && (
          <Field
            label={t("settings.suiteFolder")}
            hint={t("settings.suiteFolderHint")}
            optional
            error={form.errors.suiteFolder}
          >
            <Input
              {...form.field("suiteFolder")}
              mono
              autoComplete="off"
              spellCheck={false}
              placeholder="tests/e2e"
            />
          </Field>
        )}
        <Switch
          label={t("settings.afterDeploy")}
          hint={t("settings.afterDeployHint")}
          checked={form.values.afterDeploy}
          onCheckedChange={(checked) => form.set("afterDeploy", checked)}
        />
        <div>
          <Button type="submit" variant="primary" pending={form.pending} disabledReason={disabledReason}>
            {t("settings.save")}
          </Button>
        </div>
      </form>
    </section>
  );
}
