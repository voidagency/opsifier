import { type BoxWorkingCopy, switchBoxBranchRequest } from "@opsifier/contract";
import { useTranslation } from "react-i18next";
import { cn } from "../../../../lib/cn";
import { schemaErrors, useForm } from "../../../../lib/forms";
import { Button, Dialog, Field, Input } from "../../../../ui";
import { boxRepositoryApi } from "./api";
import { FailureBanner, type Operations, useOperation } from "./operations";

export interface BranchDialogProps {
  copy: BoxWorkingCopy;
  operations: Operations;
  onClose: () => void;
}

/** One field for both: a name that is known is switched to, and any other is made from where the box is. */
export function BranchDialog({ copy, operations, onClose }: BranchDialogProps) {
  const { t } = useTranslation("service-box-repository");
  const { project, service, openLog } = operations;
  const { perform, failure } = useOperation(operations);
  const others = copy.branches.filter(({ name }) => name !== copy.branch);
  const isKnown = (name: string) => others.some((branch) => branch.name === name);

  const form = useForm({
    t,
    initialValues: { name: "" },
    validate: ({ name }) =>
      name.trim() === copy.branch
        ? { name: t("branch.current") }
        : schemaErrors<"name">(
            switchBoxBranchRequest.pick({ name: true }),
            { name },
            { name: t(name.trim() === "" ? "branchRequired" : "branchInvalid") },
          ),
    onSubmit: async ({ name }) => {
      const wanted = name.trim();
      const done = await perform(
        () => boxRepositoryApi.switchBranch(project, service, { name: wanted, create: !isKnown(wanted) }),
        { title: t("branch.done", { branch: wanted }) },
      );
      if (done) {
        onClose();
      }
    },
  });
  const typed = form.values.name.trim();
  const makes = typed !== "" && typed !== copy.branch && !isKnown(typed);
  // A name that is already one of them isn't a search: all of them are still on offer.
  const offered = makes
    ? others.filter(({ name }) => name.toLowerCase().includes(typed.toLowerCase()))
    : others;

  return (
    <Dialog
      open
      size="sm"
      onOpenChange={(open) => {
        if (!open && !form.pending) {
          onClose();
        }
      }}
      title={t("branch.title")}
      onSubmit={form.handleSubmit}
      footer={
        <>
          <Button variant="ghost" disabled={form.pending} onClick={onClose}>
            {t("common:actions.cancel")}
          </Button>
          <Button type="submit" variant="primary" pending={form.pending}>
            {t(makes ? "branch.create" : "branch.switch")}
          </Button>
        </>
      }
    >
      <div className="grid gap-4">
        <FailureBanner title={t("branch.failed")} failure={failure} onLog={openLog} />
        <div className="grid gap-2">
          <Field
            label={t("branch.name")}
            hint={t(makes ? "branch.hintNew" : "branch.hint")}
            error={form.errors.name}
          >
            <Input {...form.field("name")} mono autoComplete="off" autoCapitalize="none" spellCheck={false} />
          </Field>
          {offered.length > 0 && (
            <ul aria-label={t("branch.known")} className="max-h-56 overflow-y-auto rounded-sm border">
              {offered.map(({ name, local, remote }) => (
                <li key={name} className="border-b last:border-b-0">
                  <button
                    type="button"
                    aria-pressed={name === typed}
                    onClick={() => form.set("name", name)}
                    className={cn(
                      "flex w-full flex-wrap items-baseline justify-between gap-x-3 px-3 py-2 text-left hover:bg-wash",
                      name === typed && "bg-wash",
                    )}
                  >
                    <span className="min-w-0 font-mono text-xs [overflow-wrap:anywhere]">{name}</span>
                    {local !== remote && (
                      <span className="text-xs text-muted">
                        {t(local ? "branch.onlyHere" : "branch.onlyThere")}
                      </span>
                    )}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
        {copy.changes.length > 0 && (
          <p className="text-sm text-muted">
            {t("branch.changes", { count: copy.changes.length + copy.changesOmitted })}
          </p>
        )}
      </div>
    </Dialog>
  );
}
