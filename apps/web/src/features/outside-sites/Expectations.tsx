import {
  type OutsideHeaderRule,
  type OutsideRecordRule,
  type OutsideRecordType,
  outsideHeaderRule,
  outsideRecordRule,
  outsideRecordType,
} from "@opsifier/contract";
import { Plus } from "lucide-react";
import { type ReactNode, useId } from "react";
import { useTranslation } from "react-i18next";
import { Button, Checkbox, Field, FormBanner, Input, Select } from "../../ui";
import {
  type Blocks,
  type DraftProblems,
  looksForText,
  missingFrom,
  newHeader,
  newPage,
  newRecord,
  newRedirect,
  type PresetName,
  presetOf,
  withPreset,
} from "./form";
import { Cell, Lines, MachineInput, NoCell, Rows } from "./Rows";
import type { SiteForm } from "./useSiteForm";

/** Adds rows that are ready to use, and that can be corrected like any other. */
function Preset({ name, form }: { name: PresetName; form: SiteForm }) {
  const { t } = useTranslation("outside-sites");
  const preset = presetOf(name, form.values.host);
  const isThere = preset !== null && missingFrom(form.values, preset).length === 0;
  const add = () => {
    if (preset !== null) {
      const { headers, records } = withPreset(form.values, preset);
      form.set("headers", headers);
      form.set("records", records);
    }
  };
  return (
    <Button
      size="sm"
      icon={<Plus aria-hidden="true" className="size-3.5" />}
      disabledReason={preset === null ? t("presets.needsHost") : isThere ? t("presets.isThere") : undefined}
      onClick={add}
    >
      {t(`presets.${name}`)}
    </Button>
  );
}

function Presets({ names, form }: { names: readonly PresetName[]; form: SiteForm }) {
  const { t } = useTranslation("outside-sites");
  return (
    <>
      <span className="ml-2 text-xs text-muted">{t("presets.label")}</span>
      {names.map((name) => (
        <Preset key={name} name={name} form={form} />
      ))}
    </>
  );
}

/** On a narrow screen, a cell under the first line of its row, which ends with the button that takes it away. */
const UNDER = "@max-4xl:order-last @max-4xl:col-span-2";

/** What a block needs of the form it is in, which can be that of something else than a site. */
export interface BlocksForm {
  values: Blocks;
  set<K extends keyof Blocks>(name: K, value: Blocks[K]): void;
}

interface BlockProps {
  form: BlocksForm;
  problems: DraftProblems;
}

/** Addresses that turn visitors away. */
export function Closed({ form, problems }: BlockProps) {
  const { t } = useTranslation("outside-sites");
  return (
    <Field label={t("blocks.closed.title")} hint={t("blocks.closed.hint")} error={problems.closed}>
      <Lines
        least={3}
        value={form.values.closed}
        onType={(closed) => form.set("closed", closed)}
        placeholder="/admin"
      />
    </Field>
  );
}

export function Pages({ form, problems }: BlockProps) {
  return (
    <Rows
      block="pages"
      rows={form.values.pages}
      problems={problems}
      lined={false}
      make={newPage}
      onChange={(rows) => form.set("pages", rows)}
      render={({ row, change, cell, remove }) => (
        <div className="grid gap-3">
          <div className="grid grid-cols-[minmax(0,1fr)_7rem_auto] gap-x-3">
            <Cell {...cell("path")}>
              {(control) => (
                <MachineInput
                  {...control}
                  value={row.path}
                  onType={(path) => change({ path })}
                  placeholder="/"
                />
              )}
            </Cell>
            <Cell {...cell("status")}>
              {(control) => (
                <MachineInput
                  {...control}
                  value={row.status}
                  onType={(status) => change({ status })}
                  inputMode="numeric"
                />
              )}
            </Cell>
            {remove}
          </div>
          <div className="grid gap-3 @xl:grid-cols-2">
            <Cell {...cell("contains")}>
              {(control) => (
                <Lines
                  {...control}
                  least={2}
                  value={row.contains}
                  onType={(contains) => change({ contains })}
                />
              )}
            </Cell>
            <Cell {...cell("lacks")}>
              {(control) => (
                <Lines {...control} least={2} value={row.lacks} onType={(lacks) => change({ lacks })} />
              )}
            </Cell>
          </div>
        </div>
      )}
    />
  );
}

export function Redirects({ form, problems }: BlockProps) {
  return (
    <Rows
      block="redirects"
      rows={form.values.redirects}
      problems={problems}
      make={newRedirect}
      onChange={(rows) => form.set("redirects", rows)}
      render={({ row, change, cell, remove }) => (
        <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-2 @4xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
          <Cell {...cell("path")}>
            {(control) => (
              <MachineInput
                {...control}
                value={row.path}
                onType={(path) => change({ path })}
                placeholder="/old"
              />
            )}
          </Cell>
          <Cell {...cell("to")} className="@max-4xl:order-last">
            {(control) => (
              <MachineInput {...control} value={row.to} onType={(to) => change({ to })} placeholder="/new" />
            )}
          </Cell>
          {remove}
        </div>
      )}
    />
  );
}

export function Headers({
  form,
  problems,
  children,
}: BlockProps & {
  /** Other ways to add rows. */
  children?: ReactNode;
}) {
  const { t } = useTranslation("outside-sites");
  const hasText = form.values.headers.some(({ rule }) => looksForText(rule));
  return (
    <Rows
      block="headers"
      rows={form.values.headers}
      problems={problems}
      make={newHeader}
      onChange={(rows) => form.set("headers", rows)}
      render={({ row, change, cell, remove }) => (
        <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] gap-x-3 gap-y-2 @4xl:grid-cols-[minmax(0,1.4fr)_9.5rem_minmax(0,1fr)_minmax(0,1fr)_5.5rem_auto]">
          <Cell {...cell("name")} className="@max-4xl:col-span-2">
            {(control) => (
              <MachineInput
                {...control}
                value={row.name}
                onType={(name) => change({ name })}
                placeholder="x-frame-options"
              />
            )}
          </Cell>
          <Cell {...cell("rule")} className={UNDER}>
            {(control) => (
              <Select
                {...control}
                value={row.rule}
                onValueChange={(rule) => change({ rule: rule as OutsideHeaderRule })}
                options={outsideHeaderRule.options.map((value) => ({ value, label: t(`rules.${value}`) }))}
              />
            )}
          </Cell>
          {looksForText(row.rule) ? (
            <Cell {...cell("value")} className={UNDER}>
              {(control) => (
                <MachineInput {...control} value={row.value} onType={(value) => change({ value })} />
              )}
            </Cell>
          ) : (
            <NoCell {...cell("value")} isUsed={hasText} />
          )}
          <Cell {...cell("paths")} className={UNDER}>
            {(control) => <Lines {...control} value={row.paths} onType={(paths) => change({ paths })} />}
          </Cell>
          <Cell {...cell("plain")} className={UNDER}>
            {(control) => (
              <span className="flex h-9 items-center">
                <Checkbox
                  {...control}
                  checked={row.plain}
                  onChange={(event) => change({ plain: event.currentTarget.checked })}
                />
              </span>
            )}
          </Cell>
          {remove}
        </div>
      )}
    >
      {children}
    </Rows>
  );
}

/** Two things that a site has or hasn't as a whole. */
function Safety({ form, problems }: BlockProps & { form: SiteForm }) {
  const { t } = useTranslation("outside-sites");
  const titleId = useId();
  const { https, certificate } = form.values;
  return (
    <section className="grid grid-cols-1 gap-3" aria-labelledby={titleId}>
      <h3 id={titleId} className="text-sm font-medium">
        {t("blocks.safety.title")}
      </h3>
      <Checkbox
        label={t("blocks.safety.https")}
        hint={t("blocks.safety.httpsHint")}
        checked={https}
        onChange={(event) => form.set("https", event.currentTarget.checked)}
      />
      <Checkbox
        label={t("blocks.safety.certificate")}
        hint={t("blocks.safety.certificateHint")}
        checked={certificate}
        onChange={(event) => form.set("certificate", event.currentTarget.checked)}
      />
      {certificate && (
        <Field
          label={t("blocks.safety.days")}
          hint={t("blocks.safety.daysHint")}
          error={problems.days}
          className="ml-6"
        >
          <Input {...form.field("days")} mono inputMode="numeric" className="max-w-24" />
        </Field>
      )}
    </section>
  );
}

function Records({ form, problems }: BlockProps & { form: SiteForm }) {
  const { t } = useTranslation("outside-sites");
  const hasText = form.values.records.some(({ rule }) => looksForText(rule));
  return (
    <Rows
      block="records"
      rows={form.values.records}
      problems={problems}
      make={newRecord}
      onChange={(rows) => form.set("records", rows)}
      render={({ row, change, cell, remove }) => (
        <div className="grid grid-cols-[6rem_minmax(0,1fr)_auto] gap-x-3 gap-y-2 @4xl:grid-cols-[6rem_minmax(0,1.4fr)_9.5rem_minmax(0,1fr)_auto]">
          <Cell {...cell("type")}>
            {(control) => (
              <Select
                {...control}
                value={row.type}
                onValueChange={(type) => change({ type: type as OutsideRecordType })}
                options={outsideRecordType.options.map((value) => ({ value, label: value }))}
              />
            )}
          </Cell>
          <Cell {...cell("name")}>
            {(control) => (
              <MachineInput
                {...control}
                value={row.name}
                onType={(name) => change({ name })}
                placeholder="shop.example"
              />
            )}
          </Cell>
          <Cell {...cell("rule")} className={UNDER}>
            {(control) => (
              <Select
                {...control}
                value={row.rule}
                onValueChange={(rule) => change({ rule: rule as OutsideRecordRule })}
                options={outsideRecordRule.options.map((value) => ({ value, label: t(`rules.${value}`) }))}
              />
            )}
          </Cell>
          {looksForText(row.rule) ? (
            <Cell {...cell("value")} className={UNDER}>
              {(control) => (
                <MachineInput {...control} value={row.value} onType={(value) => change({ value })} />
              )}
            </Cell>
          ) : (
            <NoCell {...cell("value")} isUsed={hasText} />
          )}
          {remove}
        </div>
      )}
    >
      <Presets names={["records"]} form={form} />
    </Rows>
  );
}

/** What is expected of a site, a block for each kind of thing. */
export function Expectations({ form, problems }: BlockProps & { form: SiteForm }) {
  return (
    <div className="grid grid-cols-1 gap-8">
      <Closed form={form} problems={problems} />
      <Pages form={form} problems={problems} />
      <Redirects form={form} problems={problems} />
      <Headers form={form} problems={problems}>
        <Presets names={["security", "versions"]} form={form} />
      </Headers>
      <Safety form={form} problems={problems} />
      <Records form={form} problems={problems} />
      {problems.expectations && <FormBanner>{problems.expectations}</FormBanner>}
    </div>
  );
}
