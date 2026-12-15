import {
  type BoxRepositoryAccess,
  type BoxRepositoryLink,
  cloneBoxRepositoryRequest,
} from "@opsifier/contract";
import { FolderGit2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { schemaErrors, useForm } from "../../../../lib/forms";
import { Button, Checkbox, Field } from "../../../../ui";
import { Combobox } from "../source/Combobox";
import { boxRepositoryApi } from "./api";
import { FailureBanner, type Operations, useOperation, whyNotReach } from "./operations";

export interface ClonePanelProps {
  link: BoxRepositoryLink;
  /** What the last test of the connection found, for the branches to be offered. */
  access: BoxRepositoryAccess | null;
  operations: Operations;
  busyReason: string | undefined;
}

/** Brings the linked repository into a folder of the workspace that isn't one yet. */
export function ClonePanel({ link, access, operations, busyReason }: ClonePanelProps) {
  const { t } = useTranslation("service-box-repository");
  const { project, service, openLog } = operations;
  const { perform, failure } = useOperation(operations);
  const reason = whyNotReach(link);

  const form = useForm({
    t,
    initialValues: { branch: "", replace: false },
    validate: ({ branch }) =>
      branch.trim() === ""
        ? {}
        : schemaErrors<"branch">(
            cloneBoxRepositoryRequest.pick({ branch: true }),
            { branch },
            { branch: t("branchInvalid") },
          ),
    onSubmit: async ({ branch, replace }) => {
      const wanted = branch.trim();
      await perform(
        () => boxRepositoryApi.clone(project, service, { branch: wanted === "" ? null : wanted, replace }),
        { title: t("clone.done"), hint: t("clone.doneHint") },
      );
    },
  });

  return (
    <section className="grid gap-4">
      <div className="grid gap-1 border-b pb-3">
        <h3 className="font-medium">{t("clone.title")}</h3>
        <p className="max-w-[80ch] text-sm text-muted">
          {link.folder === "." ? t("clone.intoRoot") : t("clone.intoFolder", { folder: link.folder })}
        </p>
      </div>
      <form onSubmit={form.handleSubmit} noValidate className="grid max-w-[530px] gap-4">
        <FailureBanner title={t("clone.failed")} failure={failure} onLog={openLog} />
        <Field
          label={t("clone.branch")}
          hint={
            access?.defaultBranch
              ? t("clone.branchHintKnown", { branch: access.defaultBranch })
              : t("clone.branchHint")
          }
          error={form.errors.branch}
          optional
        >
          <Combobox
            name="branch"
            value={form.values.branch}
            onValueChange={(value) => form.set("branch", value)}
            options={access?.branches ?? []}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
          />
        </Field>
        <Checkbox
          label={t("clone.replace")}
          hint={t("clone.replaceHint")}
          checked={form.values.replace}
          onChange={(event) => form.set("replace", event.currentTarget.checked)}
        />
        <div>
          <Button
            type="submit"
            variant="primary"
            icon={<FolderGit2 aria-hidden="true" className="size-4" />}
            pending={form.pending}
            disabledReason={
              form.pending
                ? undefined
                : (busyReason ?? (reason === null ? undefined : t(`reasons.${reason}`)))
            }
          >
            {t("clone.submit")}
          </Button>
        </div>
      </form>
    </section>
  );
}
