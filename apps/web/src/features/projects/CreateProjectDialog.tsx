import { createProjectRequest, isReservedProjectName } from "@opsifier/contract";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useForm } from "../../lib/forms";
import { Button, Dialog, Field, FormBanner, Input, toast } from "../../ui";
import { EphemeralFields, expiryRequestOf, noEphemeral } from "../project-expiry/EphemeralFields";
import { ClosedNetworkSwitch } from "../sandboxes/network";
import { projectsApi, projectsKey } from "./api";

export function CreateProjectDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation(["projects", "common"]);
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [ephemeral, setEphemeral] = useState(noEphemeral);
  const [closedNetwork, setClosedNetwork] = useState(false);

  const form = useForm({
    t,
    initialValues: { name: "" },
    validate: ({ name }) => {
      const parsed = createProjectRequest.safeParse({ name });
      if (parsed.success) {
        return {};
      }
      return {
        name:
          name === ""
            ? t("create.required")
            : isReservedProjectName(name)
              ? t("create.reserved")
              : t("create.invalid"),
      };
    },
    onSubmit: async ({ name }) => {
      await projectsApi.create({
        name,
        expiry: expiryRequestOf(ephemeral),
        closedNetwork: closedNetwork || undefined,
      });
      await queryClient.invalidateQueries({ queryKey: projectsKey });
      onOpenChange(false);
      toast.success(t("create.created", { name }));
      await navigate({ to: "/projects/$project", params: { project: name } });
    },
  });

  // biome-ignore lint/correctness/useExhaustiveDependencies: each opening starts from a clean form
  useEffect(() => {
    if (open) {
      form.reset({ name: "" });
      setEphemeral(noEphemeral);
      setClosedNetwork(false);
    }
  }, [open]);

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      size="sm"
      title={t("create.title")}
      description={t("create.description")}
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
        <Field label={t("create.name")} hint={t("create.nameHint")} error={form.errors.name}>
          <Input {...form.field("name")} mono autoFocus autoComplete="off" spellCheck={false} />
        </Field>
        <EphemeralFields value={ephemeral} onChange={setEphemeral} />
        <ClosedNetworkSwitch checked={closedNetwork} onChange={setClosedNetwork} />
      </div>
    </Dialog>
  );
}
