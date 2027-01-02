import { type DuplicateDataMode, duplicateProjectRequest, isReservedProjectName } from "@opsifier/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useForm } from "../../lib/forms";
import { Button, Dialog, Field, FormBanner, Input, Segmented, Switch, toast } from "../../ui";
import { EphemeralFields, expiryRequestOf, noEphemeral } from "../project-expiry/EphemeralFields";
import { projectQuery, projectsKey } from "../projects/api";
import { ClosedNetworkSwitch } from "../sandboxes/network";
import { projectDuplicateApi, suggestedCopyName } from "./api";

/** Asks for the copy's name and what it takes, then starts the copy and opens it. */
export function DuplicateProjectDialog({
  project,
  open,
  onOpenChange,
}: {
  project: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation(["project-duplicate", "common"]);
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [data, setData] = useState<DuplicateDataMode>("copy");
  const [deploy, setDeploy] = useState(true);
  const [holdMail, setHoldMail] = useState(false);
  const [ephemeral, setEphemeral] = useState(noEphemeral);
  const { data: source } = useQuery({ ...projectQuery(project), enabled: open });
  /** Null until somebody chooses: the copy is then as its original is. */
  const [closed, setClosed] = useState<boolean | null>(null);

  const form = useForm({
    t,
    initialValues: { name: suggestedCopyName(project) },
    validate: ({ name }) => {
      if (duplicateProjectRequest.shape.name.safeParse(name).success) {
        return {};
      }
      return {
        name:
          name === ""
            ? t("dialog.required")
            : isReservedProjectName(name)
              ? t("dialog.reserved")
              : t("dialog.invalid"),
      };
    },
    onSubmit: async ({ name }) => {
      await projectDuplicateApi.duplicate(project, {
        name,
        data,
        deploy,
        expiry: expiryRequestOf(ephemeral),
        closedNetwork: closed ?? undefined,
        ...(holdMail ? { holdMail } : {}),
      });
      await queryClient.invalidateQueries({ queryKey: projectsKey });
      onOpenChange(false);
      toast.success(t("dialog.started", { name }));
      await navigate({ to: "/projects/$project", params: { project: name } });
    },
  });

  // biome-ignore lint/correctness/useExhaustiveDependencies: each opening starts from a clean form
  useEffect(() => {
    if (open) {
      form.reset({ name: suggestedCopyName(project) });
      setData("copy");
      setDeploy(true);
      setHoldMail(false);
      setEphemeral(noEphemeral);
      setClosed(null);
    }
  }, [open, project]);

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      size="sm"
      title={t("dialog.title", { name: project })}
      description={t("dialog.description")}
      onSubmit={form.handleSubmit}
      footer={
        <>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            {t("common:actions.cancel")}
          </Button>
          <Button type="submit" variant="primary" pending={form.pending}>
            {t("dialog.submit")}
          </Button>
        </>
      }
    >
      <div className="grid gap-4">
        {form.banner && <FormBanner>{form.banner}</FormBanner>}
        <Field label={t("dialog.name")} hint={t("dialog.nameHint")} error={form.errors.name}>
          <Input {...form.field("name")} mono autoFocus autoComplete="off" spellCheck={false} />
        </Field>
        <Field label={t("dialog.data")} hint={t(data === "copy" ? "dialog.copyHint" : "dialog.noneHint")}>
          <Segmented
            label={t("dialog.data")}
            value={data}
            onChange={setData}
            options={[
              { value: "copy", label: t("dialog.copy") },
              { value: "none", label: t("dialog.none") },
            ]}
          />
        </Field>
        <Switch
          label={t("dialog.deploy")}
          hint={t("dialog.deployHint")}
          checked={deploy}
          onCheckedChange={setDeploy}
        />
        <Switch
          label={t("dialog.holdMail")}
          hint={t("dialog.holdMailHint")}
          checked={holdMail}
          onCheckedChange={setHoldMail}
        />
        <EphemeralFields value={ephemeral} onChange={setEphemeral} />
        <ClosedNetworkSwitch checked={closed ?? source?.closedNetwork === true} onChange={setClosed} />
      </div>
    </Dialog>
  );
}
