import { type BuiltRefKind, planRef, SHORT_COMMIT_CHARS, startImageBuildRequest } from "@opsifier/contract";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { errorMessage, useForm } from "../../lib/forms";
import { Badge, Button, Checkbox, Dialog, Field, FormBanner, Input, Segmented, Skeleton } from "../../ui";
import { useProjectRole } from "../auth/identity";
import { Combobox } from "../services/tabs/source/Combobox";
import { imageRefsQuery, imageSettingsQuery, imagesApi } from "./api";
import { useBuildCalls } from "./calls";
import { areNames, namesIn } from "./names";

interface Values extends Record<string, unknown> {
  kind: BuiltRefKind;
  ref: string;
  names: string;
  fresh: boolean;
  replace: boolean;
}

const bodyOf = ({ kind, ref, names, fresh, replace }: Values) => ({
  ref: { kind, name: ref.trim() },
  ...(namesIn(names).length > 0 ? { names: namesIn(names) } : {}),
  fresh,
  replace,
});

/** Builds a branch, a Git tag or a commit now. */
export function StartBuildDialog({
  project,
  image,
  onClose,
}: {
  project: string;
  image: string;
  onClose: () => void;
}) {
  const { t } = useTranslation(["images", "common"]);
  const role = useProjectRole(project);
  const names = role === "admin" || role === "maintainer";
  const refs = useQuery(imageRefsQuery(project, image));
  const settings = useQuery(imageSettingsQuery(project, image));
  const navigate = useNavigate();
  const { refresh } = useBuildCalls();

  const planOf = ({ kind, ref }: Values) => {
    const name = ref.trim();
    if (kind === "commit" || name === "" || settings.data === undefined) {
      return null;
    }
    const found = refs.data?.items.find((item) => item.kind === kind && item.name === name);
    // Not read yet: the word stands for the commit it will be.
    const commit = found?.commit ?? "commit".padEnd(SHORT_COMMIT_CHARS, "-");
    return planRef(settings.data.rules, { kind, name, commit });
  };

  const form = useForm<Values>({
    t,
    initialValues: { kind: "tag", ref: "", names: "", fresh: false, replace: false },
    validate: (values) => {
      const { ref: refProblem } = Object.fromEntries(
        (startImageBuildRequest.safeParse(bodyOf(values)).error?.issues ?? []).map(({ path }) => [
          String(path[0]),
          true,
        ]),
      );
      // Where a commit is, and so whether it gets a name of its own, is for the server to find out.
      const unnamed =
        values.kind !== "commit" &&
        settings.data !== undefined &&
        planOf(values) === null &&
        namesIn(values.names).length === 0;
      return {
        ...(values.ref.trim() === "" || refProblem
          ? { ref: t(values.kind === "commit" ? "errors.commit" : "errors.ref") }
          : {}),
        ...(!areNames(values.names)
          ? { names: t("errors.names") }
          : names && unnamed
            ? { names: t("errors.namesNeeded") }
            : {}),
      };
    },
    onSubmit: async (values) => {
      const { number } = await imagesApi.build(project, image, bodyOf(values));
      await refresh();
      onClose();
      await navigate({
        to: "/images/$project/$image/builds/$number",
        params: { project, image, number: String(number) },
      });
    },
  });

  const { kind, ref } = form.values;
  const plan = planOf(form.values);
  const options = (refs.data?.items ?? []).filter((item) => item.kind === kind).map(({ name }) => name);

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && !form.pending && onClose()}
      title={t("start.title", { image })}
      description={t("start.description")}
      onSubmit={form.handleSubmit}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={form.pending}>
            {t("common:actions.cancel")}
          </Button>
          <Button type="submit" variant="primary" pending={form.pending}>
            {t("start.label")}
          </Button>
        </>
      }
    >
      <div className="grid grid-cols-1 gap-4">
        {form.banner && <FormBanner>{form.banner}</FormBanner>}
        {refs.isError && (
          <FormBanner tone="warning" title={t("start.unread")}>
            {errorMessage(refs.error, t)}
          </FormBanner>
        )}
        <Segmented
          value={kind}
          onChange={(value) => {
            form.set("kind", value);
            form.set("ref", "");
          }}
          label={t("start.what")}
          options={(["tag", "branch", "commit"] as const).map((value) => ({
            value,
            label: t(`ref.${value}`),
          }))}
        />
        {refs.isPending ? (
          <Skeleton className="h-9" />
        ) : (
          <Field
            label={t(`ref.${kind}`)}
            hint={kind === "commit" ? t("start.commitHint") : undefined}
            error={form.errors.ref}
          >
            {kind === "commit" ? (
              <Input
                {...form.field("ref")}
                mono
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
              />
            ) : (
              <Combobox
                name="ref"
                value={ref}
                onValueChange={(value) => form.set("ref", value)}
                options={options}
                placeholder={kind === "tag" ? "v1.2.3" : "main"}
                emptyText={t(kind === "tag" ? "start.noTags" : "start.noBranches")}
              />
            )}
          </Field>
        )}
        {namesIn(form.values.names).length === 0 && ref.trim() !== "" && (
          <div className="grid grid-cols-1 gap-1 text-sm" aria-live="polite">
            {plan !== null ? (
              <>
                <p>{t("start.called")}</p>
                <ul className="flex flex-wrap gap-1">
                  {plan.names.map(({ name }) => (
                    <li key={name}>
                      <Badge mono>{name}</Badge>
                    </li>
                  ))}
                </ul>
              </>
            ) : (
              <p className="text-muted">
                {t(kind === "commit" ? "start.commitName" : names ? "start.noRule" : "start.noRuleOperator")}
              </p>
            )}
          </div>
        )}
        {names && (
          <Field label={t("start.names")} hint={t("start.namesHint")} error={form.errors.names} optional>
            <Input
              {...form.field("names")}
              mono
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              placeholder="1.2.3 latest"
            />
          </Field>
        )}
        <Checkbox
          checked={form.values.fresh}
          onChange={(event) => form.set("fresh", event.currentTarget.checked)}
          label={t("start.fresh")}
          hint={t("start.freshHint")}
        />
        {names && (
          <Checkbox
            checked={form.values.replace}
            onChange={(event) => form.set("replace", event.currentTarget.checked)}
            label={t("give.replace")}
            hint={t("give.replaceHint")}
          />
        )}
      </div>
    </Dialog>
  );
}
