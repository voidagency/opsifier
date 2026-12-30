import {
  type ImageRecipe,
  type ImageRefKind,
  MAX_IMAGE_RULES,
  type PlannedRef,
  type RulesPreview,
} from "@opsifier/contract";
import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Badge, Button, Field, Input, Segmented, Select } from "../../ui";
import { ArgumentsField } from "./ArgumentsField";
import { type DraftProblems, hasOwnRecipe, newRule, type RuleDraft, recipeOf } from "./draft";

type StageChoice = "image" | "last" | "named";

/** The stage a rule builds: the image's, the last one, or another. */
function StageField({
  value,
  onChange,
  image,
  error,
}: {
  value: string | null;
  onChange: (value: string | null) => void;
  /** The image's own. */
  image: string;
  error?: string;
}) {
  const { t } = useTranslation("images");
  const [naming, setNaming] = useState(value !== null && value !== "");
  const choice: StageChoice = value === null ? "image" : naming ? "named" : "last";
  const choose = (next: StageChoice) => {
    setNaming(next === "named");
    onChange(next === "image" ? null : "");
  };
  return (
    <>
      <Field label={t("form.stage")} hint={t("rules.stageHint")}>
        <Select
          className="min-w-0"
          value={choice}
          onValueChange={(next) => choose(next as StageChoice)}
          options={[
            {
              value: "image",
              label: image === "" ? t("rules.stageAsImage") : t("rules.stageOfImage", { stage: image }),
            },
            { value: "last", label: t("rules.stageLast") },
            { value: "named", label: t("rules.stageNamed") },
          ]}
        />
      </Field>
      {choice === "named" && (
        <Field label={t("rules.stageName")} hint={t("rules.stageNameHint")} error={error}>
          <Input
            mono
            value={value ?? ""}
            onChange={(event) => onChange(event.currentTarget.value)}
            placeholder="production"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
          />
        </Field>
      )}
    </>
  );
}

function PlannedLine({ planned, dockerfile }: { planned: PlannedRef; dockerfile: string }) {
  const { t } = useTranslation("images");
  return (
    <li className="grid grid-cols-1 min-w-0 gap-1 sm:flex sm:flex-wrap sm:items-center sm:gap-x-2">
      <span className="min-w-0 font-mono text-xs wrap-anywhere">{planned.name}</span>
      <span className="flex min-w-0 flex-wrap items-center gap-1">
        <span aria-hidden="true" className="text-muted">
          →
        </span>
        <span className="sr-only">{t("rules.isCalled")}</span>
        {planned.names.map(({ name }) => (
          <Badge key={name} mono>
            {name}
          </Badge>
        ))}
        {planned.unusable.length > 0 && (
          <span className="text-xs text-bad">
            {t("rules.unusable", { names: planned.unusable.join(", ") })}
          </span>
        )}
        <span className="font-mono text-xs text-muted">{dockerfile}</span>
      </span>
    </li>
  );
}

function RuleCard({
  rule,
  index,
  count,
  recipe,
  taken,
  problems,
  onChange,
  onMove,
  onRemove,
  onReveal,
}: {
  rule: RuleDraft;
  index: number;
  count: number;
  /** The image's own. */
  recipe: ImageRecipe;
  /** What it takes in the repository. Null until the repository has been read. */
  taken: RulesPreview["rules"][number] | null;
  problems: DraftProblems;
  onChange: (change: Partial<RuleDraft>) => void;
  onMove: (by: -1 | 1) => void;
  onRemove: () => void;
  onReveal: () => Promise<void>;
}) {
  const { t } = useTranslation("images");
  const [own, setOwn] = useState(hasOwnRecipe(rule));
  const problem = (field: string) => problems[`rules.${index}.${field}`];
  const position = index + 1;
  return (
    <li className="grid grid-cols-1 gap-4 rounded-sm border bg-raised p-3 md:p-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-xs text-muted">{position}</span>
        <Segmented<ImageRefKind>
          value={rule.on}
          onChange={(on) => onChange({ on })}
          label={t("rules.on")}
          options={[
            { value: "tag", label: t("ref.tag") },
            { value: "branch", label: t("ref.branch") },
          ]}
        />
        <span className="ml-auto flex items-center gap-1">
          <Button
            size="sm"
            variant="ghost"
            aria-label={t("rules.up", { position })}
            disabled={index === 0}
            onClick={() => onMove(-1)}
            icon={<ArrowUp aria-hidden="true" className="size-4" />}
          />
          <Button
            size="sm"
            variant="ghost"
            aria-label={t("rules.down", { position })}
            disabled={index === count - 1}
            onClick={() => onMove(1)}
            icon={<ArrowDown aria-hidden="true" className="size-4" />}
          />
          <Button
            size="sm"
            variant="ghost"
            aria-label={t("rules.remove", { position })}
            onClick={onRemove}
            icon={<Trash2 aria-hidden="true" className="size-4" />}
          />
        </span>
      </div>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Field
          label={t(rule.on === "tag" ? "rules.tagPattern" : "rules.branchPattern")}
          hint={t("rules.patternHint")}
          error={problem("pattern")}
        >
          <Input
            mono
            value={rule.pattern}
            onChange={(event) => onChange({ pattern: event.currentTarget.value })}
            placeholder={rule.on === "tag" ? "v{version}" : "main"}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
          />
        </Field>
        <Field label={t("rules.names")} hint={t("rules.namesHint")} error={problem("tags")}>
          <Input
            mono
            value={rule.tags}
            onChange={(event) => onChange({ tags: event.currentTarget.value })}
            placeholder={rule.on === "tag" ? "{version} latest" : "main"}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
          />
        </Field>
      </div>
      {own ? (
        <div className="grid grid-cols-1 gap-4 border-t pt-4">
          <p className="text-xs text-muted">{t("rules.ownHint")}</p>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field
              label={t("form.dockerfile")}
              hint={t("rules.dockerfileHint")}
              error={problem("dockerfile")}
              optional
            >
              <Input
                mono
                value={rule.dockerfile}
                onChange={(event) => onChange({ dockerfile: event.currentTarget.value })}
                placeholder={recipe.dockerfile}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
              />
            </Field>
            <Field
              label={t("form.context")}
              hint={t("rules.contextHint")}
              error={problem("context")}
              optional
            >
              <Input
                mono
                value={rule.context}
                onChange={(event) => onChange({ context: event.currentTarget.value })}
                placeholder={recipe.context}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
              />
            </Field>
            <StageField
              value={rule.stage}
              onChange={(stage) => onChange({ stage })}
              image={recipe.stage}
              error={problem("stage")}
            />
          </div>
          <ArgumentsField
            names={rule.argumentNames}
            value={rule.arguments}
            onChange={(value) => onChange({ arguments: value })}
            onReveal={onReveal}
            hint={t("rules.argumentsHint")}
            error={problem("arguments")}
          />
        </div>
      ) : (
        <div>
          <Button size="sm" variant="ghost" className="-ml-2.5" onClick={() => setOwn(true)}>
            {t("rules.own")}
          </Button>
        </div>
      )}
      {taken !== null && (
        <div className="grid grid-cols-1 gap-1.5 border-t pt-3">
          <p className="text-xs text-muted">
            {taken.takes === 0
              ? t("rules.takesNothing")
              : t(rule.on === "tag" ? "rules.takesTags" : "rules.takesBranches", { count: taken.takes })}
          </p>
          {taken.latest.length > 0 && (
            <ul className="grid grid-cols-1 gap-1.5">
              {taken.latest.map((planned) => (
                <PlannedLine
                  key={planned.name}
                  planned={planned}
                  dockerfile={recipeOf(rule, recipe).dockerfile}
                />
              ))}
            </ul>
          )}
        </div>
      )}
    </li>
  );
}

/** What to build of a repository and how to call it: the first rule that takes a branch or a tag is the one. */
export function RulesEditor({
  rules,
  onChange,
  recipe,
  preview,
  problems,
  onReveal,
}: {
  rules: readonly RuleDraft[];
  onChange: (rules: RuleDraft[]) => void;
  recipe: ImageRecipe;
  preview: RulesPreview | null;
  problems: DraftProblems;
  onReveal: () => Promise<void>;
}) {
  const { t } = useTranslation("images");
  const move = (from: number, by: -1 | 1) => {
    const next = [...rules];
    next.splice(from + by, 0, ...next.splice(from, 1));
    onChange(next);
  };
  return (
    <div className="grid grid-cols-1 gap-3">
      {rules.length === 0 ? (
        <p className="text-sm text-muted">{t("rules.none")}</p>
      ) : (
        <ol className="grid grid-cols-1 gap-3">
          {rules.map((rule, index) => (
            <RuleCard
              key={rule.key}
              rule={rule}
              index={index}
              count={rules.length}
              recipe={recipe}
              taken={preview?.rules[index] ?? null}
              problems={problems}
              onChange={(change) =>
                onChange(rules.map((one) => (one.key === rule.key ? { ...one, ...change } : one)))
              }
              onMove={(by) => move(index, by)}
              onRemove={() => onChange(rules.filter(({ key }) => key !== rule.key))}
              onReveal={onReveal}
            />
          ))}
        </ol>
      )}
      {rules.length < MAX_IMAGE_RULES && (
        <div className="flex flex-wrap gap-2">
          {(["tag", "branch"] as const).map((on) => (
            <Button
              key={on}
              size="sm"
              icon={<Plus aria-hidden="true" className="size-4" />}
              onClick={() => onChange([...rules, newRule(on)])}
            >
              {t(on === "tag" ? "rules.addTag" : "rules.addBranch")}
            </Button>
          ))}
        </div>
      )}
    </div>
  );
}
