import type { ActionEntry, OutsideSite } from "@opsifier/contract";
import { useQueryClient } from "@tanstack/react-query";
import { useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useForm } from "../../lib/forms";
import { Button, Dialog, Field, FormBanner, Input } from "../../ui";
import { refreshOutsideSites } from "../outside-sites/api";
import { Lines, MachineInput } from "../outside-sites/Rows";
import { outsideLogsApi } from "./api";
import { type CountDraft, countRefusal, firstDraft, problemsOf, requestOf, withFirstDay } from "./form";

/** Asks which days of the log to count, and what of them. */
export function CountDialog({
  site,
  onClose,
  onStarted,
}: {
  site: OutsideSite;
  onClose: () => void;
  /** Resolves once the page shows it. */
  onStarted: (action: ActionEntry) => Promise<void>;
}) {
  const { t } = useTranslation(["outside-logs", "common"]);
  const queryClient = useQueryClient();
  const zoneList = useId();
  const zones = useMemo(() => Intl.supportedValuesOf("timeZone"), []);
  const [first] = useState(firstDraft);
  const form = useForm<CountDraft>({
    t,
    initialValues: first,
    validate: (draft) => problemsOf(draft, t),
    onSubmit: async (draft) => {
      const action = await outsideLogsApi.ask(site.id, requestOf(draft)).catch((failure) => {
        // It could be asked for a moment ago, so what is known here of the site or its program is no longer true.
        void refreshOutsideSites(queryClient);
        throw countRefusal(failure, t);
      });
      await onStarted(action);
      onClose();
    },
  });
  const { values, errors } = form;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !form.pending) {
          onClose();
        }
      }}
      title={t("count.title", { name: site.name })}
      description={t("count.what")}
      onSubmit={form.handleSubmit}
      footer={
        <>
          <Button variant="ghost" disabled={form.pending} onClick={onClose}>
            {t("common:actions.cancel")}
          </Button>
          <Button type="submit" variant="primary" pending={form.pending}>
            {t("count.submit")}
          </Button>
        </>
      }
    >
      <div className="grid gap-4">
        {form.banner && <FormBanner>{form.banner}</FormBanner>}
        <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-2">
          <Field label={t("count.from")} hint={t("count.fromHint")} error={errors.from}>
            <Input
              type="date"
              value={values.from}
              onChange={(event) => {
                for (const [field, value] of Object.entries(
                  withFirstDay(values, event.currentTarget.value),
                )) {
                  form.set(field as keyof CountDraft, value);
                }
              }}
            />
          </Field>
          <Field label={t("count.until")} hint={t("count.untilHint")} error={errors.until}>
            <Input {...form.field("until")} type="date" />
          </Field>
        </div>
        <Field label={t("count.timeZone")} hint={t("count.timeZoneHint")} error={errors.timeZone}>
          <MachineInput
            value={values.timeZone}
            onType={(value) => form.set("timeZone", value)}
            list={zoneList}
          />
        </Field>
        <datalist id={zoneList}>
          {zones.map((zone) => (
            <option key={zone} value={zone} />
          ))}
        </datalist>
        <Field label={t("count.paths")} hint={t("count.pathsHint")} error={errors.paths} optional>
          <Lines value={values.paths} onType={(value) => form.set("paths", value)} least={2} />
        </Field>
        <Field label={t("count.agent")} hint={t("count.agentHint")} error={errors.agent} optional>
          <MachineInput value={values.agent} onType={(value) => form.set("agent", value)} />
        </Field>
        <Field label={t("count.note")} hint={t("count.noteHint")} error={errors.note} optional>
          <Input {...form.field("note")} autoComplete="off" />
        </Field>
      </div>
    </Dialog>
  );
}
