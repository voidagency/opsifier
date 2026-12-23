import {
  type BoxDatabaseEngine,
  type BoxPresetId,
  boxDatabaseEngines,
  boxPresetIds,
  resourceName,
} from "@opsifier/contract";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { useForm } from "../../lib/forms";
import { Button, Dialog, Field, FormBanner, Input, Select, Switch, toast } from "../../ui";
import { NodeField, onNode, useNodeForNew } from "../nodes/NodeField";
import { projectsKey } from "../projects/api";
import { boxApi } from "./api";

const NO_PRESET = "none";

const blank = {
  name: "",
  preset: NO_PRESET as BoxPresetId | typeof NO_PRESET,
  withDatabase: false,
  engine: "mariadb" as BoxDatabaseEngine,
  /** Null until someone types one: it follows the box's name. Spelled as the API names the field. */
  "database.name": null as string | null,
};

const databaseNameOf = ({ name, "database.name": typed }: typeof blank): string =>
  typed ?? (name === "" ? "" : `${name}-db`);

export function CreateBoxDialog({
  project,
  open,
  onOpenChange,
}: {
  project: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation(["box", "services", "databases", "common"]);
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [node, setNode] = useNodeForNew(open);

  const nameProblem = (name: string): string | undefined => {
    if (resourceName.safeParse(name).success) {
      return undefined;
    }
    return name === "" ? t("services:create.required") : t("services:create.invalid");
  };

  const form = useForm({
    t,
    initialValues: blank,
    validate: (values) => ({
      name: nameProblem(values.name),
      "database.name": values.withDatabase ? nameProblem(databaseNameOf(values)) : undefined,
    }),
    onSubmit: async (values) => {
      const { name, preset, withDatabase, engine } = values;
      const database = withDatabase ? { engine, name: databaseNameOf(values) } : null;
      await boxApi.create(project, {
        name,
        preset: preset === NO_PRESET ? null : preset,
        ...(database === null ? {} : { database }),
        ...onNode(node),
      });
      await queryClient.invalidateQueries({ queryKey: projectsKey });
      onOpenChange(false);
      toast.success(
        t("create.created", { name }),
        database === null ? undefined : t("create.databaseStarting", { name: database.name }),
      );
      await navigate({
        to: "/projects/$project/box/$service/modules",
        params: { project, service: name },
      });
    },
  });

  // biome-ignore lint/correctness/useExhaustiveDependencies: each opening starts from a clean form
  useEffect(() => {
    if (open) {
      form.reset(blank);
    }
  }, [open]);

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      size="sm"
      title={t("create.title")}
      description={t("create.description", { project })}
      onSubmit={form.handleSubmit}
      footer={
        <>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            {t("common:actions.cancel")}
          </Button>
          <Button type="submit" variant="primary" pending={form.pending}>
            {t("create.submit")}
          </Button>
        </>
      }
    >
      <div className="grid gap-4">
        {form.banner && <FormBanner>{form.banner}</FormBanner>}
        <Field
          label={t("services:create.name")}
          hint={t("services:create.nameHint")}
          error={form.errors.name}
        >
          <Input {...form.field("name")} mono autoFocus autoComplete="off" spellCheck={false} />
        </Field>
        <NodeField value={node} onChange={setNode} />
        <Field label={t("create.preset")} hint={t("create.presetHint")}>
          <Select
            value={form.values.preset}
            onValueChange={(value) => form.set("preset", value as BoxPresetId | typeof NO_PRESET)}
            aria-label={t("create.preset")}
            options={[
              { value: NO_PRESET, label: t("create.noPreset") },
              ...boxPresetIds.map((id) => ({ value: id, label: t(`presets.${id}.name`) })),
            ]}
          />
        </Field>
        <Switch
          label={t("create.withDatabase")}
          hint={t("create.withDatabaseHint")}
          checked={form.values.withDatabase}
          onCheckedChange={(checked) => form.set("withDatabase", checked)}
        />
        {form.values.withDatabase && (
          <>
            <Field label={t("create.engine")} hint={t("create.engineHint")}>
              <Select
                value={form.values.engine}
                onValueChange={(value) => form.set("engine", value as BoxDatabaseEngine)}
                options={boxDatabaseEngines.map((engine) => ({
                  value: engine,
                  label: t(`databases:engines.${engine}`),
                }))}
              />
            </Field>
            <Field
              label={t("create.databaseName")}
              hint={t("create.databaseNameHint")}
              error={form.errors["database.name"]}
            >
              <Input
                name="database.name"
                value={databaseNameOf(form.values)}
                onChange={(event) => form.set("database.name", event.currentTarget.value)}
                mono
                autoComplete="off"
                spellCheck={false}
              />
            </Field>
          </>
        )}
      </div>
    </Dialog>
  );
}
