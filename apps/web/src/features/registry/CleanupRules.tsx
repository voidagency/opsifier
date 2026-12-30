import {
  MAX_REGISTRY_RULES,
  type RegistryCleanupRule,
  type RegistryCleanupSettings,
  type RegistryKeep,
} from "@opsifier/contract";
import { useQuery } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, Plus, X } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn";
import { formatBytes } from "../../lib/format";
import { Button, Field, Input, Select } from "../../ui";
import { useServiceParams } from "../services/api";
import { tagFamiliesQuery } from "./api";
import {
  type CleanupDraft,
  type CleanupProblems,
  newRule,
  type RuleDraft,
  type RuleProblem,
} from "./cleanup-values";

const KEEPS: readonly RegistryKeep["type"][] = ["days", "latest", "always"];
const UNTAGGED_KEEPS: readonly CleanupDraft["untagged"][] = ["always", "days"];
/** As many as can be looked through in one glance. */
const SHOWN_FAMILIES = 8;

/** One rule as a sentence, for who can only read it and for what it took away. */
export function RuleInWords({ rule: { images, tags, keep } }: { rule: RegistryCleanupRule }) {
  const { t } = useTranslation("registry");
  const words =
    keep.type === "always"
      ? t("cleanup.words.always")
      : keep.type === "days"
        ? t("cleanup.words.days", { count: keep.days })
        : t("cleanup.words.latest", { count: keep.count });
  return (
    <span className="[overflow-wrap:anywhere]">
      <span className="font-mono">{tags}</span>{" "}
      {images !== "*" && <span className="text-muted">{t("cleanup.words.in", { images })} </span>}
      <span>{words}</span>
    </span>
  );
}

/** The rules as they are, for a role that can't change them. */
export function RuleList({ settings }: { settings: RegistryCleanupSettings }) {
  const { t } = useTranslation("registry");
  const { rules, production, downloadedDays, untaggedDays } = settings;
  return (
    <section className="grid gap-2 text-sm">
      <h3 className="eyebrow">{t("cleanup.rules.title")}</h3>
      {rules.length === 0 ? (
        <p>{t("cleanup.rules.none")}</p>
      ) : (
        <ol className="grid max-w-[700px] list-decimal gap-1 pl-5">
          {rules.map((rule, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: the place of a rule is what it is known by
            <li key={index}>
              <RuleInWords rule={rule} />
            </li>
          ))}
        </ol>
      )}
      {production.length > 0 && (
        <p className="max-w-[70ch] text-muted">
          {t("cleanup.words.production", { tags: production.join(", "), count: downloadedDays })}
        </p>
      )}
      <p className="max-w-[70ch] text-muted">
        {untaggedDays === null
          ? t("cleanup.words.untaggedAlways")
          : t("cleanup.words.untagged", { count: untaggedDays })}
      </p>
    </section>
  );
}

/** A name over a control: on every rule on a phone, and only over the first one where they line up. */
function Labelled({
  label,
  first,
  className,
  children,
}: {
  label: string;
  first: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={cn("grid min-w-0 grid-cols-[minmax(0,1fr)] gap-1", className)}>
      <span aria-hidden="true" className={cn("text-xs text-muted", !first && "md:hidden")}>
        {label}
      </span>
      {children}
    </div>
  );
}

function RuleRow({
  rule,
  number,
  last,
  problem,
  change,
  move,
  remove,
}: {
  rule: RuleDraft;
  number: number;
  last: boolean;
  problem: RuleProblem | undefined;
  change: (changes: Partial<RuleDraft>) => void;
  move: (by: -1 | 1) => void;
  remove: () => void;
}) {
  const { t } = useTranslation("registry");
  const first = number === 1;
  const problemId = `rule-${rule.key}-problem`;
  const wrong = (...about: RuleProblem[]) =>
    problem !== undefined && about.includes(problem)
      ? ({ "aria-invalid": true, "aria-describedby": problemId } as const)
      : {};
  return (
    <li className="grid gap-1.5 border-b py-3 last:border-b-0 md:py-2">
      <div className="grid grid-cols-2 items-end gap-x-3 gap-y-2 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,2fr)_auto]">
        <Labelled label={t("cleanup.rules.tags")} first={first}>
          <Input
            mono
            value={rule.tags}
            onChange={(event) => change({ tags: event.target.value })}
            aria-label={t("cleanup.rules.tagsOf", { number })}
            autoCapitalize="none"
            spellCheck={false}
            placeholder="review-*"
            {...wrong("tags")}
          />
        </Labelled>
        <Labelled label={t("cleanup.rules.images")} first={first}>
          <Input
            mono
            value={rule.images}
            onChange={(event) => change({ images: event.target.value })}
            aria-label={t("cleanup.rules.imagesOf", { number })}
            autoCapitalize="none"
            spellCheck={false}
            placeholder="*"
            {...wrong("images")}
          />
        </Labelled>
        <Labelled label={t("cleanup.rules.keep")} first={first} className="max-md:col-span-2">
          <div className="flex min-w-0 items-center gap-2">
            <div className="min-w-0 flex-1">
              <Select
                value={rule.keep}
                onValueChange={(keep) => change({ keep: keep as RuleDraft["keep"] })}
                aria-label={t("cleanup.rules.keepOf", { number })}
                options={KEEPS.map((value) => ({ value, label: t(`cleanup.rules.keeps.${value}`) }))}
              />
            </div>
            {rule.keep !== "always" && (
              <>
                <div className="w-14 shrink-0 md:w-18">
                  <Input
                    value={rule.amount}
                    onChange={(event) => change({ amount: event.target.value })}
                    inputMode="numeric"
                    aria-label={t(`cleanup.rules.amountsOf.${rule.keep}`, { number })}
                    {...wrong("days", "latest")}
                  />
                </div>
                <span aria-hidden="true" className="shrink-0 whitespace-nowrap text-sm text-muted md:w-24">
                  {t(`cleanup.rules.amounts.${rule.keep}`)}
                </span>
              </>
            )}
          </div>
        </Labelled>
        <div className="col-span-2 flex justify-end gap-1 md:col-span-1">
          <Button
            size="icon"
            variant="ghost"
            aria-label={t("cleanup.rules.up", { number })}
            disabled={first}
            onClick={() => move(-1)}
          >
            <ArrowUp aria-hidden="true" className="size-4" />
          </Button>
          <Button
            size="icon"
            variant="ghost"
            aria-label={t("cleanup.rules.down", { number })}
            disabled={last}
            onClick={() => move(1)}
          >
            <ArrowDown aria-hidden="true" className="size-4" />
          </Button>
          <Button
            size="icon"
            variant="ghost"
            aria-label={t("cleanup.rules.remove", { number })}
            onClick={remove}
          >
            <X aria-hidden="true" className="size-4" />
          </Button>
        </div>
      </div>
      {problem !== undefined && (
        <p id={problemId} className="text-xs text-bad">
          {t(`cleanup.rules.wrong.${problem}`)}
        </p>
      )}
    </li>
  );
}

/** How the registry's own tags start, each a rule to begin with. Nothing here is one until it is chosen. */
function Families({ taken, add }: { taken: readonly string[]; add: (tags: string) => void }) {
  const { t } = useTranslation("registry");
  const { project, service } = useServiceParams();
  const { data } = useQuery(tagFamiliesQuery(project, service));
  if (data?.status !== "ready") {
    return null;
  }
  const families = data.families.filter(({ pattern }) => !taken.includes(pattern)).slice(0, SHOWN_FAMILIES);
  if (families.length === 0) {
    return null;
  }
  return (
    <div className="grid gap-1.5">
      <p className="text-sm text-muted">{t("cleanup.rules.starts")}</p>
      <ul className="flex flex-wrap gap-2">
        {families.map(({ pattern, versions, bytes }) => (
          <li key={pattern} className="min-w-0 max-w-full">
            <Button
              size="sm"
              className="max-w-full"
              aria-label={t("cleanup.rules.addFor", { tags: pattern })}
              onClick={() => add(pattern)}
            >
              <Plus aria-hidden="true" className="size-3.5 shrink-0" />
              <span className={cn("truncate", pattern !== "*" && "font-mono")}>
                {pattern === "*" ? t("cleanup.rules.others") : pattern}
              </span>
              <span className="whitespace-nowrap text-muted">
                {t("cleanup.rules.family", { count: versions, size: formatBytes(bytes) })}
              </span>
            </Button>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** For how long what no longer has a tag stays, which no rule can say: rules go by tags. */
function Untagged({
  draft,
  wrong,
  onChange,
}: {
  draft: CleanupDraft;
  wrong: boolean;
  onChange: (draft: CleanupDraft) => void;
}) {
  const { t } = useTranslation("registry");
  const { untagged, untaggedDays } = draft;
  return (
    <section className="grid gap-3">
      <h3 className="eyebrow">{t("cleanup.untagged.title")}</h3>
      <p className="max-w-[70ch] text-sm">{t("cleanup.untagged.what")}</p>
      <Labelled label={t("cleanup.rules.keep")} first>
        <div className="flex min-w-0 items-center gap-2">
          <div className="w-40">
            <Select
              value={untagged}
              onValueChange={(keep) => onChange({ ...draft, untagged: keep as CleanupDraft["untagged"] })}
              aria-label={t("cleanup.untagged.keep")}
              options={UNTAGGED_KEEPS.map((value) => ({ value, label: t(`cleanup.rules.keeps.${value}`) }))}
            />
          </div>
          {untagged === "days" && (
            <>
              <div className="w-18 shrink-0">
                <Input
                  value={untaggedDays}
                  onChange={(event) => onChange({ ...draft, untaggedDays: event.target.value })}
                  inputMode="numeric"
                  aria-label={t("cleanup.untagged.days")}
                  {...(wrong
                    ? ({ "aria-invalid": true, "aria-describedby": "untagged-problem" } as const)
                    : {})}
                />
              </div>
              <span aria-hidden="true" className="text-sm text-muted">
                {t("cleanup.rules.amounts.days")}
              </span>
            </>
          )}
        </div>
      </Labelled>
      {wrong && (
        <p id="untagged-problem" className="text-xs text-bad">
          {t("cleanup.untagged.wrong")}
        </p>
      )}
      {untagged === "days" && <p className="max-w-[70ch] text-xs text-muted">{t("cleanup.untagged.hint")}</p>}
    </section>
  );
}

/** The rules as somebody writes them, and what stays whatever they say. */
export function RulesForm({
  draft,
  problems,
  onChange,
}: {
  draft: CleanupDraft;
  problems: CleanupProblems | null;
  onChange: (draft: CleanupDraft) => void;
}) {
  const { t } = useTranslation("registry");
  const { rules, production, downloadedDays } = draft;
  const put = (next: RuleDraft[]) => onChange({ ...draft, rules: next });
  const add = (tags = "") => put([...rules, newRule(tags)]);
  const move = (index: number, by: -1 | 1) => {
    const next = [...rules];
    const [moved] = next.splice(index, 1);
    if (moved !== undefined) {
      next.splice(index + by, 0, moved);
      put(next);
    }
  };
  return (
    <>
      <section className="grid gap-3">
        <h3 className="eyebrow">{t("cleanup.rules.title")}</h3>
        {rules.length === 0 ? (
          <p className="text-sm">{t("cleanup.rules.none")}</p>
        ) : (
          <ol className="border-y">
            {rules.map((rule, index) => (
              <RuleRow
                key={rule.key}
                rule={rule}
                number={index + 1}
                last={index === rules.length - 1}
                problem={problems?.rules.get(rule.key)}
                change={(changes) =>
                  put(rules.map((one) => (one.key === rule.key ? { ...one, ...changes } : one)))
                }
                move={(by) => move(index, by)}
                remove={() => put(rules.filter(({ key }) => key !== rule.key))}
              />
            ))}
          </ol>
        )}
        <div>
          <Button
            icon={<Plus aria-hidden="true" className="size-4" />}
            disabledReason={
              rules.length >= MAX_REGISTRY_RULES
                ? t("cleanup.rules.tooMany", { count: MAX_REGISTRY_RULES })
                : undefined
            }
            onClick={() => add()}
          >
            {t("cleanup.rules.add")}
          </Button>
        </div>
        {rules.length < MAX_REGISTRY_RULES && <Families taken={rules.map(({ tags }) => tags)} add={add} />}
      </section>
      <Untagged draft={draft} wrong={problems?.untaggedDays ?? false} onChange={onChange} />
      <section className="grid gap-3">
        <h3 className="eyebrow">{t("cleanup.stays.title")}</h3>
        <p className="max-w-[70ch] text-sm">{t("cleanup.stays.used")}</p>
        <div className="grid items-start gap-4 md:grid-cols-2">
          <Field
            label={t("cleanup.stays.production")}
            hint={t("cleanup.stays.productionHint")}
            error={
              problems?.production ? t(`cleanup.stays.productionWrong.${problems.production}`) : undefined
            }
            optional
          >
            <Input
              mono
              value={production}
              onChange={(event) => onChange({ ...draft, production: event.target.value })}
              autoCapitalize="none"
              spellCheck={false}
              placeholder="v* production"
            />
          </Field>
          <Field
            label={t("cleanup.stays.downloaded")}
            hint={t("cleanup.stays.downloadedHint")}
            error={problems?.downloadedDays ? t("cleanup.stays.downloadedWrong") : undefined}
          >
            <div className="flex items-center gap-2">
              <div className="w-24">
                <Input
                  value={downloadedDays}
                  onChange={(event) => onChange({ ...draft, downloadedDays: event.target.value })}
                  inputMode="numeric"
                />
              </div>
              <span className="text-sm text-muted">{t("cleanup.rules.amounts.days")}</span>
            </div>
          </Field>
        </div>
      </section>
    </>
  );
}
