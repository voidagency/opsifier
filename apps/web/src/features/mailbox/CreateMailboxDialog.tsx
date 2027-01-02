import { createMailboxRequest, MAILBOX_NAME, MAIN_NODE, maySendMail } from "@opsifier/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { useForm } from "../../lib/forms";
import { Button, Dialog, Field, FormBanner, Input, toast } from "../../ui";
import { NodeField, useNodeForNew } from "../nodes/NodeField";
import { projectQuery, projectsKey } from "../projects/api";
import { mailboxApi } from "./api";

export function CreateMailboxDialog({
  project,
  open,
  onOpenChange,
}: {
  project: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation(["mailbox", "services", "common"]);
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { data: shown } = useQuery({ ...projectQuery(project), enabled: open });
  // It only holds the mail of its own server, so it starts from one that runs something that can send some.
  const senders = shown?.services.filter(({ type }) => maySendMail(type)) ?? [];
  const [node, setNode] = useNodeForNew(
    open,
    senders.map((service) => service.node ?? MAIN_NODE),
  );

  const form = useForm({
    t,
    initialValues: { name: MAILBOX_NAME },
    validate: ({ name }) =>
      createMailboxRequest.safeParse({ name }).success
        ? {}
        : { name: name === "" ? t("services:create.required") : t("services:create.invalid") },
    onSubmit: async ({ name }) => {
      // Said of the panel's own server too: left out, the panel would choose.
      await mailboxApi.create(project, { name, node });
      await queryClient.invalidateQueries({ queryKey: projectsKey });
      onOpenChange(false);
      toast.success(t("create.created", { name }));
      await navigate({ to: "/projects/$project/mailbox/$service/", params: { project, service: name } });
    },
  });

  // biome-ignore lint/correctness/useExhaustiveDependencies: each opening starts from a clean form
  useEffect(() => {
    if (open) {
      form.reset({ name: MAILBOX_NAME });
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
        <FormBanner tone="warning">{t("create.warning", { project })}</FormBanner>
        <Field
          label={t("services:create.name")}
          hint={t("services:create.nameHint")}
          error={form.errors.name}
        >
          <Input {...form.field("name")} mono autoFocus autoComplete="off" spellCheck={false} />
        </Field>
        <NodeField value={node} onChange={setNode} hint={t("create.nodeHint")} />
      </div>
    </Dialog>
  );
}
