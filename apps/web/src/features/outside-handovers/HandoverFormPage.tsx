import { type OutsideHandover, type OutsideSite, saveOutsideHandoverRequest } from "@opsifier/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { errorMessage } from "../../lib/forms";
import {
  Button,
  buttonClass,
  EmptyState,
  ErrorState,
  Field,
  FormBanner,
  Input,
  SectionIntro,
  Skeleton,
  Textarea,
  toast,
} from "../../ui";
import { outsideSiteQuery, refreshOutsideSites } from "../outside-sites/api";
import { Closed, Headers, Pages, Redirects } from "../outside-sites/Expectations";
import type { DraftProblems } from "../outside-sites/form";
import { Cell, Lines, MachineInput, Rows } from "../outside-sites/Rows";
import { usePlacedForm } from "../outside-sites/usePlacedForm";
import { outsideHandoversApi, siteHandoversQuery } from "./api";
import {
  draftAfter,
  draftOf,
  type HandoverDraft,
  newCheck,
  newDraft,
  newProof,
  newStep,
  problemsIn,
  problemsOf,
  requestOf,
} from "./form";

const hasPlace = (field: string): boolean =>
  Object.hasOwn(saveOutsideHandoverRequest.shape, field.split(".")[0] ?? "");

/** The form of a version, new or not. */
function useHandoverForm(first: HandoverDraft, save: (draft: HandoverDraft) => Promise<void>) {
  const { t } = useTranslation(["outside-handovers", "common"]);
  return usePlacedForm<HandoverDraft>({
    t,
    first,
    save,
    problemsOf: (draft) => problemsOf(draft, t),
    refusalsOf: (draft, fields) => problemsIn(draft, fields, t),
    hasPlace,
  });
}

interface PartProps {
  form: ReturnType<typeof useHandoverForm>["form"];
  problems: DraftProblems;
}

/** What is wrong with a block as a whole, such as having nothing in it. */
function BlockProblem({ children }: { children: ReactNode }) {
  return children === undefined ? null : (
    <p role="alert" data-invalid className="scroll-my-4 text-xs text-bad">
      {children}
    </p>
  );
}

/** What they are given: all of it is in the document, and in this order. */
function Written({ form, problems }: PartProps) {
  const { t } = useTranslation("outside-handovers");
  const { values } = form;
  return (
    <>
      <section className="grid grid-cols-1 gap-4" aria-label={t("form.version")}>
        <SectionIntro pictogram="deployment" title={t("form.version")} />
        <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-2">
          <Field label={t("form.name")} hint={t("form.nameHint")} error={problems.version}>
            <MachineInput
              value={values.version}
              onType={(version) => form.set("version", version)}
              placeholder="1.4.0"
            />
          </Field>
          <Field
            label={t("form.reference")}
            hint={t("form.referenceHint")}
            error={problems.reference}
            optional
          >
            <Input {...form.field("reference")} autoComplete="off" />
          </Field>
        </div>
        <Field label={t("form.brings")} hint={t("form.bringsHint")} error={problems.brings}>
          <Textarea {...form.field("brings")} rows={4} />
        </Field>
      </section>
      <section className="grid grid-cols-1 gap-6" aria-label={t("form.install")}>
        <SectionIntro pictogram="checklist" title={t("form.install")} description={t("form.installHint")} />
        <div className="grid grid-cols-1 gap-2">
          <Rows
            ns="outside-handovers"
            block="steps"
            rows={values.steps}
            problems={problems}
            lined={false}
            make={newStep}
            onChange={(rows) => form.set("steps", rows)}
            render={({ row, change, cell, remove }) => (
              <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-3">
                <Cell {...cell("text")}>
                  {(control) => (
                    <Textarea
                      {...control}
                      rows={2}
                      value={row.text}
                      onChange={(event) => change({ text: event.currentTarget.value })}
                    />
                  )}
                </Cell>
                {remove}
                <Cell {...cell("commands")}>
                  {(control) => (
                    <Lines {...control} value={row.commands} onType={(commands) => change({ commands })} />
                  )}
                </Cell>
              </div>
            )}
          />
          <BlockProblem>{problems.steps}</BlockProblem>
        </div>
        <div className="grid grid-cols-1 gap-2">
          <Rows
            ns="outside-handovers"
            block="checks"
            rows={values.checks}
            problems={problems}
            make={newCheck}
            onChange={(rows) => form.set("checks", rows)}
            render={({ row, change, cell, remove }) => (
              <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-2 @4xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
                <Cell {...cell("gesture")}>
                  {(control) => (
                    <Input
                      {...control}
                      value={row.gesture}
                      onChange={(event) => change({ gesture: event.currentTarget.value })}
                    />
                  )}
                </Cell>
                <Cell {...cell("expected")} className="@max-4xl:order-last">
                  {(control) => (
                    <Input
                      {...control}
                      value={row.expected}
                      onChange={(event) => change({ expected: event.currentTarget.value })}
                    />
                  )}
                </Cell>
                {remove}
              </div>
            )}
          />
          <BlockProblem>{problems.checks}</BlockProblem>
        </div>
        <Field label={t("form.back")} hint={t("form.backHint")} error={problems.back}>
          <Textarea {...form.field("back")} rows={3} />
        </Field>
        <div className="grid grid-cols-1 gap-2">
          <Rows
            ns="outside-handovers"
            block="proofs"
            rows={values.proofs}
            problems={problems}
            make={newProof}
            onChange={(rows) => form.set("proofs", rows)}
            render={({ row, change, cell, remove }) => (
              <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-2 @4xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
                <Cell {...cell("text")}>
                  {(control) => (
                    <Input
                      {...control}
                      value={row.text}
                      onChange={(event) => change({ text: event.currentTarget.value })}
                    />
                  )}
                </Cell>
                <Cell {...cell("url")} className="@max-4xl:order-last">
                  {(control) => (
                    <MachineInput
                      {...control}
                      value={row.url}
                      onType={(url) => change({ url })}
                      placeholder="https://"
                      inputMode="url"
                    />
                  )}
                </Cell>
                {remove}
              </div>
            )}
          />
          <BlockProblem>{problems.proofs}</BlockProblem>
        </div>
      </section>
    </>
  );
}

/** What tells this version from the one before. It stays in the panel. */
function Signs({ form, problems }: PartProps) {
  const { t } = useTranslation("outside-handovers");
  return (
    <section className="grid grid-cols-1 gap-6" aria-label={t("form.signs")}>
      <div className="grid gap-1">
        <SectionIntro pictogram="test" title={t("form.signs")} />
        <p className="max-w-[75ch] text-sm text-muted">{t("form.signsHint")}</p>
      </div>
      <Pages form={form} problems={problems} />
      <Closed form={form} problems={problems} />
      <Redirects form={form} problems={problems} />
      <Headers form={form} problems={problems} />
      <BlockProblem>{problems.signs}</BlockProblem>
    </section>
  );
}

/** Without one, it writes one: from the last of the site when there is one, as most are installed alike. */
function HandoverForm({
  site,
  handover,
  before,
}: {
  site: OutsideSite;
  handover: OutsideHandover | null;
  before?: OutsideHandover | undefined;
}) {
  const { t } = useTranslation(["outside-handovers", "common"]);
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [first] = useState(() =>
    handover !== null ? draftOf(handover) : before !== undefined ? draftAfter(before) : newDraft(),
  );
  const { form, problems } = useHandoverForm(first, async (draft) => {
    const body = requestOf(draft);
    const saved = await (handover === null
      ? outsideHandoversApi.write(site.id, body)
      : outsideHandoversApi.change(site.id, handover.id, body));
    await refreshOutsideSites(queryClient);
    toast.success(t("form.saved", { version: saved.version }));
    await navigate({
      to: "/settings/outside-sites/$site/handovers/$handover",
      params: { site: site.id, handover: saved.id },
    });
  });
  const isGiven = handover !== null && handover.handedAt !== null;
  return (
    <form onSubmit={form.handleSubmit} noValidate className="grid max-w-[1000px] grid-cols-1 gap-10">
      {isGiven ? (
        <FormBanner tone="info">{t("form.given")}</FormBanner>
      ) : (
        <>
          {before !== undefined && (
            <FormBanner tone="info">{t("form.after", { version: before.version })}</FormBanner>
          )}
          <Written form={form} problems={problems} />
        </>
      )}
      <Signs form={form} problems={problems} />
      {form.banner && <FormBanner>{form.banner}</FormBanner>}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" variant="primary" pending={form.pending}>
          {t("form.save")}
        </Button>
        <Link to="/settings/outside-sites/$site" params={{ site: site.id }} className={buttonClass("ghost")}>
          {t("common:actions.cancel")}
        </Link>
      </div>
    </form>
  );
}

const PAGE = "grid grid-cols-[minmax(0,1fr)] gap-8 px-4 py-6 md:px-6 lg:px-8";

/** The form of a version of the site in the address, once both are known. */
function FormPage({ id }: { id: string | null }) {
  const { t } = useTranslation(["outside-handovers", "common"]);
  const { site: siteId } = useParams({ strict: false }) as { site: string };
  const site = useQuery(outsideSiteQuery(siteId));
  const list = useQuery(siteHandoversQuery(siteId));
  const failed = [site, list].find(({ isError, data }) => isError && data === undefined);
  if (failed !== undefined) {
    return (
      <div className={PAGE}>
        <ErrorState message={errorMessage(failed.error, t)} onRetry={() => failed.refetch()} />
      </div>
    );
  }
  if (site.data === undefined || list.data === undefined) {
    return (
      <div className={PAGE}>
        <Skeleton className="h-12" />
        <Skeleton className="h-40" />
      </div>
    );
  }
  const { handovers } = list.data;
  const handover = id === null ? null : handovers.find((one) => one.id === id);
  return (
    <div className={PAGE}>
      {handover === undefined ? (
        <EmptyState illustration="no-activity" title={t("gone")} />
      ) : (
        <>
          <h2 className="text-lg font-medium wrap-anywhere">
            {handover === null
              ? t("form.new", { name: site.data.name })
              : t("form.change", { version: handover.version })}
          </h2>
          <HandoverForm
            // What somebody types stays, whatever is read again meanwhile.
            key={`${siteId} ${id}`}
            site={site.data}
            handover={handover}
            before={handover === null ? handovers.find(({ handedAt }) => handedAt !== null) : undefined}
          />
        </>
      )}
    </div>
  );
}

export const NewHandoverPage = () => <FormPage id={null} />;

export function ChangeHandoverPage() {
  const { handover } = useParams({ strict: false }) as { handover: string };
  return <FormPage id={handover} />;
}
