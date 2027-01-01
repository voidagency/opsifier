import { MAX_EXCEPTION_DAYS, type WatchExceptionKind } from "@opsifier/contract";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { useForm } from "../../lib/forms";
import { Button, Dialog, Field, FormBanner, Input, MonoValue, Segmented, Textarea, toast } from "../../ui";
import { dayFromNow, formatDay, securityApi, securityKey } from "./api";

/** What an exception is made for: one advisory, in one package at one version. */
export interface RiskTarget {
  advisory: string;
  packageName: string;
  installedVersion: string;
}

/** How long an exception lasts unless somebody picks another day. */
const DEFAULT_DAYS = 90;

/**
 * Leaves one vulnerability out of the counts and the alerts until a day, with the reason. At that day
 * it counts again, and is announced as new if it is still there.
 */
export function AcceptRiskDialog({
  project,
  service,
  target,
  onClose,
}: {
  project: string;
  service: string;
  target: RiskTarget | null;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation(["security", "common"]);
  const queryClient = useQueryClient();
  const form = useForm({
    t,
    initialValues: {
      kind: "accepted_risk" as WatchExceptionKind,
      reason: "",
      endsAt: dayFromNow(DEFAULT_DAYS),
    },
    validate: ({ reason, endsAt }) => ({
      ...(reason.trim() === "" ? { reason: t("accept.reasonRequired") } : {}),
      ...(endsAt === "" ? { endsAt: t("accept.endsAtRequired") } : {}),
    }),
    onSubmit: async ({ kind, reason, endsAt }) => {
      if (target === null) {
        return;
      }
      const created = await securityApi.accept(project, service, {
        advisory: target.advisory,
        packageName: target.packageName,
        installedVersion: target.installedVersion === "" ? undefined : target.installedVersion,
        kind,
        reason: reason.trim(),
        endsAt,
      });
      await queryClient.invalidateQueries({ queryKey: securityKey });
      await queryClient.invalidateQueries({ queryKey: ["services", project, service] });
      toast.success(
        t("accept.done", {
          advisory: target.advisory,
          date: formatDay(created.items[0]?.endsAt ?? `${endsAt}T23:59:59Z`, i18n.language),
        }),
      );
      onClose();
    },
  });
  const { reset } = form;
  // biome-ignore lint/correctness/useExhaustiveDependencies: emptied each time it opens on a vulnerability
  useEffect(() => {
    if (target !== null) {
      reset({ kind: "accepted_risk", reason: "", endsAt: dayFromNow(DEFAULT_DAYS) });
    }
  }, [target]);

  return (
    <Dialog
      open={target !== null}
      onOpenChange={(open) => (open ? undefined : onClose())}
      title={t("accept.title")}
      description={t("accept.description")}
      onSubmit={form.handleSubmit}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={form.pending}>
            {t("common:actions.cancel")}
          </Button>
          <Button type="submit" variant="primary" pending={form.pending}>
            {t("accept.submit")}
          </Button>
        </>
      }
    >
      <div className="grid gap-4">
        {form.banner && <FormBanner>{form.banner}</FormBanner>}
        {target !== null && (
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm">
            <dt className="text-muted">{t("accept.advisory")}</dt>
            <dd>
              <MonoValue value={target.advisory} />
            </dd>
            <dt className="text-muted">{t("accept.package")}</dt>
            <dd>
              <MonoValue
                value={
                  target.installedVersion === ""
                    ? target.packageName
                    : `${target.packageName} ${target.installedVersion}`
                }
                truncate
              />
            </dd>
          </dl>
        )}
        <Segmented
          label={t("accept.kind")}
          value={form.values.kind}
          onChange={(kind) => form.set("kind", kind)}
          options={(["accepted_risk", "false_positive"] as const).map((value) => ({
            value,
            label: t(`kinds.${value}`),
          }))}
        />
        <Field label={t("accept.reason")} hint={t("accept.reasonHint")} error={form.errors.reason}>
          <Textarea {...form.field("reason")} rows={3} maxLength={2000} />
        </Field>
        <Field
          label={t("accept.endsAt")}
          hint={t("accept.endsAtHint", { days: MAX_EXCEPTION_DAYS })}
          error={form.errors.endsAt}
        >
          <Input
            {...form.field("endsAt")}
            type="date"
            min={dayFromNow(1)}
            max={dayFromNow(MAX_EXCEPTION_DAYS)}
            className="max-w-48"
          />
        </Field>
      </div>
    </Dialog>
  );
}
