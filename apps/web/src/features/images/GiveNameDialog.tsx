import { imageTagName } from "@opsifier/contract";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { useForm } from "../../lib/forms";
import { Button, Checkbox, Dialog, Field, FormBanner, Input, Select } from "../../ui";
import { imageBuildsQuery, imagesApi } from "./api";
import { useBuildCalls } from "./calls";
import { shortCommit } from "./parts";

/** Gives the image of a build one more name in its registries. Nothing is built again. */
export function GiveNameDialog({
  project,
  image,
  build,
  onClose,
  onStarted,
}: {
  project: string;
  image: string;
  /** The build it is about, when there is no choice to make. */
  build?: number;
  onClose: () => void;
  onStarted: (actionId: string) => void;
}) {
  const { t } = useTranslation(["images", "common"]);
  const { refresh } = useBuildCalls();
  const { data } = useInfiniteQuery({ ...imageBuildsQuery(project, image), enabled: build === undefined });
  const made = (data?.pages.flatMap(({ items }) => items) ?? []).filter(({ digest }) => digest !== null);
  const form = useForm({
    t,
    initialValues: { name: "", build: build === undefined ? "" : String(build), replace: false },
    validate: (values) => ({
      ...(imageTagName.safeParse(values.name).success ? {} : { name: t("errors.name") }),
      ...(values.build === "" ? { build: t("errors.build") } : {}),
    }),
    onSubmit: async (values) => {
      const { id } = await imagesApi.giveName(project, image, {
        name: values.name,
        build: Number(values.build),
        replace: values.replace,
      });
      await refresh();
      onStarted(id);
      onClose();
    },
  });
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && !form.pending && onClose()}
      size="sm"
      title={build === undefined ? t("give.title") : t("give.titleOf", { number: build })}
      description={t("give.description")}
      onSubmit={form.handleSubmit}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={form.pending}>
            {t("common:actions.cancel")}
          </Button>
          <Button type="submit" variant="primary" pending={form.pending}>
            {t("give.label")}
          </Button>
        </>
      }
    >
      <div className="grid grid-cols-1 gap-4">
        {form.banner && <FormBanner>{form.banner}</FormBanner>}
        {build === undefined && (
          <Field
            label={t("give.build")}
            hint={made.length === 0 ? t("give.noBuild") : undefined}
            error={form.errors.build}
          >
            <Select
              className="min-w-0"
              value={form.values.build}
              onValueChange={(value) => form.set("build", value)}
              placeholder={t("give.choose")}
              disabled={made.length === 0}
              options={made.map(({ number, ref, commit }) => ({
                value: String(number),
                label: `#${number} · ${ref.kind === "commit" ? shortCommit(commit) : ref.name}`,
              }))}
            />
          </Field>
        )}
        <Field label={t("give.name")} hint={t("give.nameHint")} error={form.errors.name}>
          <Input
            {...form.field("name")}
            mono
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            placeholder="prod"
          />
        </Field>
        <Checkbox
          checked={form.values.replace}
          onChange={(event) => form.set("replace", event.currentTarget.checked)}
          label={t("give.replace")}
          hint={t("give.replaceHint")}
        />
      </div>
    </Dialog>
  );
}
