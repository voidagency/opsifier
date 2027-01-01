import type { ActionEntry, OutsideSite } from "@opsifier/contract";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { useForm } from "../../lib/forms";
import { Button, Dialog, Field, FormBanner, Input } from "../../ui";
import { refreshOutsideSites } from "../outside-sites/api";
import { MachineInput } from "../outside-sites/Rows";
import { outsideDeliveriesApi } from "./api";
import { type DeliveryDraft, deliveryOf, deliveryProblems, refusalOf } from "./form";

/** Asks for the version to put online, and says first what decides whether it stays. */
export function DeliverDialog({
  site,
  versions,
  onClose,
  onStarted,
}: {
  site: OutsideSite;
  /** Those that its program allows. */
  versions: string;
  onClose: () => void;
  /** Resolves once the page shows it. */
  onStarted: (action: ActionEntry) => Promise<void>;
}) {
  const { t } = useTranslation(["outside-deliveries", "common"]);
  const queryClient = useQueryClient();
  // Without one, the panel has nothing to go by, and stops before anything is asked of the program.
  const hasPage = site.expectations.some(({ kind }) => kind === "page");
  const form = useForm<DeliveryDraft>({
    t,
    initialValues: { version: "", note: "" },
    validate: (draft) => deliveryProblems(draft, versions, t),
    onSubmit: async (draft) => {
      const action = await outsideDeliveriesApi.deliver(site.id, deliveryOf(draft)).catch((failure) => {
        // It could be asked for a moment ago, so what is known here of the site or its program is no longer true.
        void refreshOutsideSites(queryClient);
        throw refusalOf(failure, (field, message) => (field === "version" ? t("problems.refused") : message));
      });
      await onStarted(action);
      onClose();
    },
  });
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !form.pending) {
          onClose();
        }
      }}
      size="sm"
      title={t("deliver.title", { name: site.name })}
      description={t("deliver.what")}
      onSubmit={form.handleSubmit}
      footer={
        <>
          <Button variant="ghost" disabled={form.pending} onClick={onClose}>
            {t("common:actions.cancel")}
          </Button>
          <Button
            type="submit"
            variant="primary"
            pending={form.pending}
            disabledReason={hasPage ? undefined : t("deliver.noPageReason")}
          >
            {t("deliver.submit")}
          </Button>
        </>
      }
    >
      <div className="grid gap-4">
        {form.banner && <FormBanner>{form.banner}</FormBanner>}
        {!hasPage && (
          <FormBanner tone="warning">
            {t("deliver.noPage")}{" "}
            <Link
              to="/settings/outside-sites/$site/edit"
              params={{ site: site.id }}
              className="underline underline-offset-2 hover:no-underline"
            >
              {t("deliver.expect")}
            </Link>
          </FormBanner>
        )}
        <Field
          label={t("deliver.version")}
          hint={versions === "*" ? t("deliver.anyHint") : t("deliver.versionHint", { versions })}
          error={form.errors.version}
        >
          <MachineInput value={form.values.version} onType={(value) => form.set("version", value)} />
        </Field>
        <Field label={t("deliver.note")} hint={t("deliver.noteHint")} error={form.errors.note} optional>
          <Input {...form.field("note")} autoComplete="off" />
        </Field>
      </div>
    </Dialog>
  );
}
