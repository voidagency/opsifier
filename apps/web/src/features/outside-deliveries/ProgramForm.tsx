import type { OutsideProgram, OutsideSite, OutsideStepName } from "@opsifier/contract";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useForm } from "../../lib/forms";
import { Button, Field, FormBanner, Input, SectionIntro, toast } from "../../ui";
import { refreshOutsideSites } from "../outside-sites/api";
import { Lines, MachineInput } from "../outside-sites/Rows";
import { outsideDeliveriesApi, siteProgramQuery } from "./api";
import {
  deliverySteps,
  draftOf,
  onlyCounts,
  type ProgramDraft,
  problemsOf,
  programRefusal,
  requestOf,
} from "./form";

/** What the commands of a step are given, each with what it holds. */
function Variables({
  label,
  names,
}: {
  label: string;
  names: ReadonlyArray<"VERSION" | "PREVIOUS" | "SAVED" | "FROM" | "UNTIL">;
}) {
  const { t } = useTranslation("outside-deliveries");
  return (
    <dl aria-label={label} className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm">
      {names.map((name) => (
        <div key={name} className="contents">
          <dt className="font-mono">${name}</dt>
          <dd className="text-muted">{t(`steps.${name}`)}</dd>
        </div>
      ))}
    </dl>
  );
}

/** What the program of a site does. Without one, it is written for the first time. */
export function ProgramForm({
  site: { id, name },
  program,
  disabledReason,
}: {
  site: OutsideSite;
  program: OutsideProgram | null;
  /** Why it can't be saved for now. */
  disabledReason: string | undefined;
}) {
  const { t } = useTranslation(["outside-deliveries", "common"]);
  const queryClient = useQueryClient();
  // Read once: what is read again later doesn't move under who fills it in.
  const [first] = useState(() => draftOf(program));
  const form = useForm<ProgramDraft>({
    t,
    initialValues: first,
    validate: (draft) => problemsOf(draft, t),
    onSubmit: async (draft) => {
      const saved = await outsideDeliveriesApi.saveProgram(id, requestOf(draft)).catch((failure) => {
        throw programRefusal(failure, t);
      });
      queryClient.setQueryData(siteProgramQuery(id, false).queryKey, saved);
      form.reset(draftOf(saved));
      toast.success(
        t("save.done", { name }),
        saved.state.standing === "other_program" ? t("save.replace") : undefined,
      );
      await refreshOutsideSites(queryClient);
    },
  });
  const { values, errors } = form;
  const step = (name: OutsideStepName, optional: boolean, placeholder?: string) => (
    <Field
      key={name}
      label={
        <>
          {t(`steps.${name}`)} <span className="font-mono font-normal text-muted">{name}</span>
        </>
      }
      hint={t(`steps.${name}Hint`)}
      error={errors[`steps.${name}`]}
      optional={optional}
    >
      <Lines
        value={values[`steps.${name}`]}
        onType={(value) => form.set(`steps.${name}`, value)}
        least={3}
        placeholder={placeholder}
      />
    </Field>
  );
  const isCounting = onlyCounts(values);
  return (
    <form onSubmit={form.handleSubmit} noValidate className="grid grid-cols-1 gap-8">
      <section className="grid grid-cols-1 gap-4" aria-label={t("steps.title")}>
        <SectionIntro pictogram="editor" title={t("steps.title")} description={t("steps.about")} />
        <Variables label={t("steps.variables")} names={["VERSION", "PREVIOUS", "SAVED"]} />
        {deliverySteps.map((name) => step(name, isCounting || name === "prepare" || name === "back"))}
      </section>
      <section className="grid grid-cols-1 gap-4" aria-label={t("log.title")}>
        <SectionIntro pictogram="logs" title={t("log.title")} description={t("log.about")} />
        <Variables label={t("log.variables")} names={["FROM", "UNTIL"]} />
        {step("logs", true, "zcat -f /var/log/nginx/access.log*")}
      </section>
      <section className="grid grid-cols-1 gap-4" aria-label={t("limits.title")}>
        <SectionIntro pictogram="settings" title={t("limits.title")} />
        <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-3">
          <Field label={t("limits.versions")} hint={t("limits.versionsHint")} error={errors.versions}>
            <MachineInput value={values.versions} onType={(value) => form.set("versions", value)} />
          </Field>
          <Field
            label={t("limits.stepMinutes")}
            hint={t("limits.stepMinutesHint")}
            error={errors.stepMinutes}
          >
            <Input {...form.field("stepMinutes")} inputMode="numeric" autoComplete="off" mono />
          </Field>
          <Field
            label={t("limits.settleMinutes")}
            hint={t("limits.settleMinutesHint")}
            error={errors.settleMinutes}
          >
            <Input {...form.field("settleMinutes")} inputMode="numeric" autoComplete="off" mono />
          </Field>
        </div>
      </section>
      {form.banner && <FormBanner>{form.banner}</FormBanner>}
      <div>
        <Button type="submit" variant="primary" pending={form.pending} disabledReason={disabledReason}>
          {t("save.label")}
        </Button>
      </div>
    </form>
  );
}
