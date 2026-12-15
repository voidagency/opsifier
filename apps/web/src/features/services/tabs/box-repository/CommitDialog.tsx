import { type CommitBoxRepositoryRequest, commitBoxRepositoryRequest } from "@opsifier/contract";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { formatRelativeTime } from "../../../../lib/format";
import { schemaErrors, useForm } from "../../../../lib/forms";
import { Button, Dialog, Field, Input, Textarea } from "../../../../ui";
import { useCurrentUser } from "../../../auth/session";
import { boxDependenciesQuery } from "../box-dependencies/api";
import { boxRepositoryApi } from "./api";
import { type CommitAuthor, rememberAuthor, rememberedAuthor } from "./author";
import { FailureBanner, type Operations, useOperation } from "./operations";
import { packagesMoved } from "./update-message";

/** The files that were chosen, and what was checked out then. */
export type CommitTarget = Pick<CommitBoxRepositoryRequest, "paths" | "branch" | "head">;

export interface CommitDialogProps extends CommitTarget {
  folder: string;
  /** Who Git is set to sign commits as in this box, if it is. */
  identity: CommitAuthor | null;
  operations: Operations;
  onClose: () => void;
  onDone: () => void;
}

/** The message of a commit and who makes it. Its files were chosen before, and are committed as they are. */
export function CommitDialog({
  paths,
  branch,
  head,
  folder,
  identity,
  operations,
  onClose,
  onDone,
}: CommitDialogProps) {
  const { t, i18n } = useTranslation("service-box-repository");
  const { project, service, openLog } = operations;
  const user = useCurrentUser();
  const { perform, failure } = useOperation(operations);
  const { data: dependencies } = useQuery(boxDependenciesQuery(project, service));
  const lastUpdate = dependencies?.lastUpdate ?? null;
  const moved = packagesMoved(lastUpdate, folder, paths);
  // Read once: what is typed here isn't replaced by what becomes known later.
  const [author] = useState<CommitAuthor>(
    () =>
      (user === null ? null : rememberedAuthor(user.id)) ??
      identity ?? { name: "", email: user?.email ?? "" },
  );

  const form = useForm({
    t,
    initialValues: { message: "", name: author.name, email: author.email },
    validate: ({ message, name, email }) => {
      const { message: wrongMessage } = schemaErrors<"message">(
        commitBoxRepositoryRequest.pick({ message: true }),
        { message },
        { message: t(message.trim() === "" ? "commit.messageRequired" : "commit.messageInvalid") },
      );
      const wrongAuthor = schemaErrors<"name" | "email">(
        commitBoxRepositoryRequest.shape.author,
        { name, email },
        {
          name: t(name.trim() === "" ? "commit.nameRequired" : "commit.nameInvalid"),
          email: t("commit.emailInvalid"),
        },
      );
      return { ...(wrongMessage === undefined ? {} : { message: wrongMessage }), ...wrongAuthor };
    },
    onSubmit: async ({ message, name, email }) => {
      const signed = { name: name.trim(), email: email.trim() };
      const done = await perform(
        () => boxRepositoryApi.commit(project, service, { paths, message, author: signed, branch, head }),
        { title: t("commit.done") },
      );
      if (done) {
        if (user !== null) {
          rememberAuthor(user.id, signed);
        }
        onDone();
      }
    },
  });

  const describeUpdate = () => {
    const [first] = moved;
    const title =
      first !== undefined && moved.length === 1
        ? t("commit.updateOne", { name: first.name, version: first.to })
        : t("commit.updateMany", { count: moved.length });
    const details = moved.map(({ name, from, to }) => `- ${name} ${from} -> ${to}`);
    form.set("message", moved.length === 1 ? title : [title, "", ...details].join("\n"));
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        // It goes on in the box whether this is open or not, and its end is told here.
        if (!open && !form.pending) {
          onClose();
        }
      }}
      title={t("commit.title", { count: paths.length, branch })}
      onSubmit={form.handleSubmit}
      footer={
        <>
          <Button variant="ghost" disabled={form.pending} onClick={onClose}>
            {t("common:actions.cancel")}
          </Button>
          <Button type="submit" variant="primary" pending={form.pending}>
            {t("commit.submit")}
          </Button>
        </>
      }
    >
      <div className="grid gap-4">
        <FailureBanner title={t("commit.failed")} failure={failure} onLog={openLog} />
        <div className="grid gap-2">
          <Field label={t("commit.message")} hint={t("commit.messageHint")} error={form.errors.message}>
            <Textarea {...form.field("message")} rows={5} />
          </Field>
          {moved.length > 0 && lastUpdate !== null && (
            <button
              type="button"
              onClick={describeUpdate}
              className="justify-self-start text-left text-sm text-muted underline underline-offset-2 hover:text-ink"
            >
              {t("commit.fromUpdate", { when: formatRelativeTime(lastUpdate.finishedAt, i18n.language) })}
            </button>
          )}
        </div>
        <div className="grid items-start gap-4 sm:grid-cols-2">
          <Field label={t("commit.name")} hint={t("commit.nameHint")} error={form.errors.name}>
            <Input {...form.field("name")} autoComplete="name" />
          </Field>
          <Field label={t("commit.email")} hint={t("commit.emailHint")} error={form.errors.email}>
            <Input {...form.field("email")} type="email" autoComplete="email" />
          </Field>
        </div>
        <p className="text-xs text-muted">{t("commit.hooks")}</p>
      </div>
    </Dialog>
  );
}
