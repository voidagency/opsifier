import { type ImageBuilder, MAIN_NODE, saveImageBuilderRequest } from "@opsifier/contract";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { schemaErrors, useForm } from "../../lib/forms";
import { Button, Checkbox, Dialog, Field, FormBanner, Input, Select } from "../../ui";
import { refusalOf, useServerName, useServers } from "../nodes/servers";
import { imageBuildingApi, imageDestinationsQuery } from "./api";
import { useBuildCalls } from "./calls";

const NO_MIRROR = "none";
const MB_PER_GB = 1024;

interface Values extends Record<string, unknown> {
  server: string;
  cpus: string;
  memory: string;
  atOnce: string;
  cache: string;
  mirror: string;
  isDefault: boolean;
}

const bodyOf = ({ cpus, memory, atOnce, cache, mirror, isDefault }: Values) => ({
  cpus: Number(cpus),
  memoryMb: Math.round(Number(memory) * MB_PER_GB),
  atOnce: Number(atOnce),
  cacheGb: Number(cache),
  mirror: mirror === NO_MIRROR ? null : mirror,
  isDefault,
});

/** Lets a server build images, or changes how much of it they may take. */
export function BuilderDialog({
  builder,
  taken,
  onClose,
  onStarted,
}: {
  /** Null to choose a server that doesn't build yet. */
  builder: ImageBuilder | null;
  /** The servers that already build. */
  taken: readonly string[];
  onClose: () => void;
  onStarted: (actionId: string) => void;
}) {
  const { t } = useTranslation(["settings-image-building", "common"]);
  const nameOf = useServerName();
  const { refresh } = useBuildCalls();
  const all = useServers();
  const { data: registries } = useQuery(imageDestinationsQuery);
  const mirrors = (registries?.items ?? []).filter(({ address }) => address !== "docker.io");
  const choices = (
    all.length > 0
      ? all.map((server) => ({
          value: server.key,
          label: server.name,
          disabled: ["away", "outdated"].includes(refusalOf(server) ?? ""),
        }))
      : [{ value: MAIN_NODE, label: nameOf(MAIN_NODE), disabled: false }]
  ).filter(({ value }) => !taken.includes(value));
  const only = choices.filter(({ disabled }) => !disabled);
  const form = useForm<Values>({
    t,
    initialValues: {
      server: builder?.server ?? (only.length === 1 ? (only[0]?.value ?? "") : ""),
      cpus: String(builder?.cpus ?? 2),
      memory: String((builder?.memoryMb ?? 4 * MB_PER_GB) / MB_PER_GB),
      atOnce: String(builder?.atOnce ?? 1),
      cache: String(builder?.cacheGb ?? 20),
      mirror: builder?.mirror?.id ?? NO_MIRROR,
      isDefault: builder?.isDefault ?? taken.length === 0,
    },
    validate: (values) => {
      const problems = schemaErrors<"cpus" | "memoryMb" | "atOnce" | "cacheGb">(
        saveImageBuilderRequest,
        bodyOf(values),
        {
          cpus: t("builder.errors.cpus"),
          memoryMb: t("builder.errors.memory"),
          atOnce: t("builder.errors.atOnce"),
          cacheGb: t("builder.errors.cache"),
        },
      );
      return {
        ...(values.server === "" ? { server: t("builder.errors.server") } : {}),
        ...(problems.cpus && { cpus: problems.cpus }),
        ...(problems.memoryMb && { memory: problems.memoryMb }),
        ...(problems.atOnce && { atOnce: problems.atOnce }),
        ...(problems.cacheGb && { cache: problems.cacheGb }),
      };
    },
    onSubmit: async (values) => {
      const { id } = await imageBuildingApi.saveBuilder(values.server, bodyOf(values));
      await refresh();
      onClose();
      onStarted(id);
    },
  });
  // No limit here for the browser to check in its own words: each field says what it takes.
  const number = (name: "cpus" | "memory" | "atOnce" | "cache") => (
    <Input {...form.field(name)} type="number" inputMode="decimal" step="any" />
  );
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && !form.pending && onClose()}
      size="md"
      title={builder === null ? t("builder.add") : t("builder.edit", { server: nameOf(builder.server) })}
      description={t("builder.description")}
      onSubmit={form.handleSubmit}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={form.pending}>
            {t("common:actions.cancel")}
          </Button>
          <Button type="submit" variant="primary" pending={form.pending}>
            {t(builder === null ? "builder.submit" : "save")}
          </Button>
        </>
      }
    >
      <div className="grid grid-cols-1 gap-4">
        {form.banner && <FormBanner>{form.banner}</FormBanner>}
        <FormBanner tone="warning">{t("builder.trust")}</FormBanner>
        {builder === null && (
          <Field
            label={t("builder.server")}
            hint={choices.length === 0 ? t("builder.allTaken") : undefined}
            error={form.errors.server}
          >
            <Select
              className="min-w-0"
              value={form.values.server}
              onValueChange={(value) => form.set("server", value)}
              placeholder={t("builder.choose")}
              disabled={choices.length === 0}
              options={choices}
            />
          </Field>
        )}
        <div className="grid grid-cols-2 items-start gap-4">
          <Field label={t("builder.cpus")} hint={t("builder.cpusHint")} error={form.errors.cpus}>
            {number("cpus")}
          </Field>
          <Field label={t("builder.memory")} hint={t("builder.memoryHint")} error={form.errors.memory}>
            {number("memory")}
          </Field>
          <Field label={t("builder.atOnce")} hint={t("builder.atOnceHint")} error={form.errors.atOnce}>
            {number("atOnce")}
          </Field>
          <Field label={t("builder.cache")} hint={t("builder.cacheHint")} error={form.errors.cache}>
            {number("cache")}
          </Field>
        </div>
        <p className="text-xs text-muted">{t("builder.disk")}</p>
        {mirrors.length > 0 && (
          <Field label={t("builder.mirror")} hint={t("builder.mirrorHint")}>
            <Select
              className="min-w-0"
              value={form.values.mirror}
              onValueChange={(value) => form.set("mirror", value)}
              options={[
                { value: NO_MIRROR, label: t("builder.noMirror") },
                ...mirrors.map(({ id, name }) => ({ value: id, label: name })),
              ]}
            />
          </Field>
        )}
        <Checkbox
          checked={form.values.isDefault}
          onChange={(event) => form.set("isDefault", event.currentTarget.checked)}
          disabled={builder?.isDefault || taken.length === 0}
          label={t("builder.usual")}
          hint={t("builder.usualHint")}
        />
      </div>
    </Dialog>
  );
}
