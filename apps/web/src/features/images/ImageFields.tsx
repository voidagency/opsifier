import {
  type ImagePlatform,
  type ImageRecipe,
  type ImageRefs,
  type ImageSettings,
  MAX_IMAGE_TARGETS,
  previewRules,
} from "@opsifier/contract";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Plus, Trash2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn";
import { errorMessage, type useForm } from "../../lib/forms";
import {
  Button,
  Checkbox,
  Field,
  FormBanner,
  Input,
  SectionIntro,
  Segmented,
  Select,
  Switch,
  toast,
} from "../../ui";
import { useServerName } from "../nodes/servers";
import { githubRepositoriesQuery } from "../services/tabs/source/api";
import { Combobox } from "../services/tabs/source/Combobox";
import { ArgumentsField } from "./ArgumentsField";
import { imageBuildersQuery, imageDestinationsQuery, imagesApi } from "./api";
import {
  ANY_SERVER,
  type DraftProblems,
  type ImageDraft,
  NO_SERVER_LEFT,
  namingOf,
  newTarget,
  sourceOf,
  type TargetDraft,
  withArguments,
} from "./draft";
import { RulesEditor } from "./RulesEditor";

type ImageForm = ReturnType<typeof useForm<ImageDraft>>;

const SEARCH_DELAY_MS = 200;

function useDebounced(value: string): string {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [value]);
  return debounced;
}

/** Where the code is. With an account on GitHub the repository is searched for, otherwise it is typed. */
function SourceFields({
  form,
  problems,
  github,
}: {
  form: ImageForm;
  problems: DraftProblems;
  github: boolean;
}) {
  const { t } = useTranslation("images");
  const { host, repository } = form.values;
  const search = useDebounced(repository.trim());
  const searching = github && host === "github";
  const found = useQuery({ ...githubRepositoriesQuery(search), enabled: searching });
  return (
    <section className="grid grid-cols-1 gap-4" aria-label={t("form.code")}>
      <SectionIntro pictogram="git" title={t("form.code")} />
      <Segmented
        value={host}
        onChange={(value) => form.set("host", value)}
        label={t("form.host")}
        options={[
          { value: "github", label: "GitHub" },
          { value: "git", label: t("form.otherHost") },
        ]}
      />
      {host === "github" ? (
        <Field
          label={t("form.repository")}
          hint={github ? undefined : t("form.repositoryPublic")}
          error={problems["source.repository"]}
        >
          {searching ? (
            <Combobox
              name="repository"
              value={repository}
              onValueChange={(value) => form.set("repository", value)}
              options={(found.data?.items ?? []).map((item) => ({
                value: item.fullName,
                note: item.private ? t("form.private") : undefined,
              }))}
              filter={false}
              placeholder="team/app"
              emptyText={t(found.isPending ? "form.searching" : "form.notFound")}
            />
          ) : (
            <Input
              {...form.field("repository")}
              mono
              placeholder="team/app"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
            />
          )}
        </Field>
      ) : (
        <Field label={t("form.url")} hint={t("form.urlHint")} error={problems["source.url"]}>
          <Input
            {...form.field("url")}
            mono
            placeholder="git@git.example.com:team/app.git"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
          />
        </Field>
      )}
    </section>
  );
}

/** What the image is made with, for which processor, and by which server. */
function RecipeFields({
  form,
  problems,
  admin,
  lostServer,
  onReveal,
}: {
  form: ImageForm;
  problems: DraftProblems;
  admin: boolean;
  /** The one that built it, when it is no longer there. */
  lostServer: string | null;
  onReveal: () => Promise<void>;
}) {
  const { t } = useTranslation("images");
  const nameOf = useServerName();
  const { data } = useQuery({ ...imageBuildersQuery, enabled: admin });
  const { platform, server } = form.values;
  const builders = data?.items ?? [];
  const usual = builders.find(({ isDefault }) => isDefault);
  const known = builders.map((builder) => builder.server);
  const lost = server === NO_SERVER_LEFT;
  const servers = lost || server === ANY_SERVER || known.includes(server) ? known : [...known, server];
  return (
    <section className="grid grid-cols-1 gap-4" aria-label={t("form.recipe")}>
      <SectionIntro pictogram="dockerfile" title={t("form.recipe")} />
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Field label={t("form.dockerfile")} hint={t("form.dockerfileHint")} error={problems.dockerfile}>
          <Input
            {...form.field("dockerfile")}
            mono
            placeholder="Dockerfile"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
          />
        </Field>
        <Field label={t("form.context")} hint={t("form.contextHint")} error={problems.context}>
          <Input
            {...form.field("context")}
            mono
            placeholder="/"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
          />
        </Field>
        <Field label={t("form.stage")} hint={t("form.stageHint")} error={problems.stage} optional>
          <Input {...form.field("stage")} mono autoComplete="off" autoCapitalize="none" spellCheck={false} />
        </Field>
        <Field
          label={t("form.server")}
          hint={t("form.serverHint")}
          error={lost ? t("form.lostServer") : undefined}
        >
          <Select
            className="min-w-0"
            value={server}
            onValueChange={(value) => form.set("server", value)}
            options={[
              {
                value: ANY_SERVER,
                label:
                  usual === undefined
                    ? t("form.anyServer")
                    : t("form.usualServer", { server: nameOf(usual.server) }),
              },
              ...servers.map((value) => ({ value, label: nameOf(value) })),
              ...(lostServer === null
                ? []
                : [
                    {
                      value: NO_SERVER_LEFT,
                      label: t("form.goneServer", { server: lostServer }),
                      disabled: true,
                    },
                  ]),
            ]}
          />
        </Field>
      </div>
      <div className="grid grid-cols-1 gap-1.5">
        <h3 className="text-sm font-medium">{t("form.platform")}</h3>
        <Segmented<ImagePlatform>
          value={platform}
          onChange={(value) => form.set("platform", value)}
          label={t("form.platform")}
          options={[
            { value: "linux/amd64", label: t("platform.amd64") },
            { value: "linux/arm64", label: t("platform.arm64") },
          ]}
        />
        <p className="text-xs text-muted">{t("form.platformHint")}</p>
      </div>
      <ArgumentsField
        names={form.values.argumentNames}
        value={form.values.arguments}
        onChange={(value) => form.set("arguments", value)}
        onReveal={onReveal}
        hint={t("form.argumentsHint")}
        error={problems.arguments}
      />
    </section>
  );
}

/** Which registries the image goes to, and which others its base images are read from. */
function RegistryFields({
  form,
  problems,
  admin,
  settings,
}: {
  form: ImageForm;
  problems: DraftProblems;
  admin: boolean;
  settings: ImageSettings | null;
}) {
  const { t } = useTranslation("images");
  const { data } = useQuery({ ...imageDestinationsQuery, enabled: admin });
  const { targets, reads } = form.values;
  // Those of the image too, for whoever may not list the panel's.
  const registries = new Map(
    [
      ...(settings?.targets.map(({ destination }) => destination) ?? []),
      ...(settings?.reads ?? []),
      ...(data?.items ?? []),
    ].map(({ id, name, address }) => [id, { id, name, address }]),
  );
  const change = (key: string, value: Partial<TargetDraft>) =>
    form.set(
      "targets",
      targets.map((target) => (target.key === key ? { ...target, ...value } : target)),
    );
  const others = [...registries.values()].filter(
    ({ id }) => !targets.some(({ destination }) => destination === id),
  );
  return (
    <section className="grid grid-cols-1 gap-4" aria-label={t("form.registries")}>
      <SectionIntro pictogram="image" title={t("form.registries")} description={t("form.registriesHint")} />
      {admin && data?.items.length === 0 && (
        <FormBanner tone="warning">
          {t("form.noRegistry")}{" "}
          <Link to="/settings/server/image-building" className="underline underline-offset-2">
            {t("troubles.toBuilding")}
          </Link>
        </FormBanner>
      )}
      {problems.targets !== undefined && <FormBanner>{problems.targets}</FormBanner>}
      <ul className="grid grid-cols-1 gap-4 sm:gap-3">
        {targets.map((target, index) => (
          <li
            key={target.key}
            className={cn(
              "grid grid-cols-1 gap-3 sm:items-start sm:gap-x-4",
              targets.length > 1 ? "sm:grid-cols-[1fr_1fr_auto]" : "sm:grid-cols-2",
            )}
          >
            <Field
              label={t("form.registry")}
              hint={t("form.registryHint")}
              error={problems[`targets.${index}.destination`]}
            >
              <Select
                className="min-w-0"
                value={target.destination}
                onValueChange={(destination) => change(target.key, { destination })}
                placeholder={t("form.chooseRegistry")}
                options={[...registries.values()].map(({ id, name, address }) => ({
                  value: id,
                  label: name === address ? name : `${name} (${address})`,
                }))}
              />
            </Field>
            <Field
              label={t("form.target")}
              hint={t("form.targetHint")}
              error={problems[`targets.${index}.repository`]}
            >
              <Input
                mono
                value={target.repository}
                onChange={(event) => change(target.key, { repository: event.currentTarget.value })}
                placeholder="team/app"
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
              />
            </Field>
            {targets.length > 1 && (
              <Button
                variant="ghost"
                className="justify-self-start sm:mt-6"
                aria-label={t("form.removeTarget", { position: index + 1 })}
                icon={<Trash2 aria-hidden="true" className="size-4" />}
                onClick={() =>
                  form.set(
                    "targets",
                    targets.filter(({ key }) => key !== target.key),
                  )
                }
              />
            )}
          </li>
        ))}
      </ul>
      {targets.length < MAX_IMAGE_TARGETS && registries.size > 1 && (
        <div>
          <Button
            size="sm"
            icon={<Plus aria-hidden="true" className="size-4" />}
            onClick={() => form.set("targets", [...targets, newTarget()])}
          >
            {t("form.addTarget")}
          </Button>
        </div>
      )}
      {others.length > 0 && (
        <fieldset className="grid grid-cols-1 gap-2">
          <legend className="mb-1.5 text-sm font-medium">{t("form.reads")}</legend>
          {others.map(({ id, name, address }) => (
            <Checkbox
              key={id}
              checked={reads.includes(id)}
              onChange={(event) =>
                form.set(
                  "reads",
                  event.currentTarget.checked ? [...reads, id] : reads.filter((one) => one !== id),
                )
              }
              label={name === address ? name : `${name} (${address})`}
            />
          ))}
          <p className="text-xs text-muted">{t("form.readsHint")}</p>
        </fieldset>
      )}
    </section>
  );
}

/** The rules, and what they would make of the repository as it is now. */
function RuleFields({
  form,
  problems,
  project,
  image,
  onReveal,
}: {
  form: ImageForm;
  problems: DraftProblems;
  project: string;
  image: string | null;
  onReveal: () => Promise<void>;
}) {
  const { t } = useTranslation(["images", "common"]);
  const [read, setRead] = useState<{ of: string; refs: ImageRefs } | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const { rules, dockerfile, context, stage, watch } = form.values;
  const source = sourceOf(form.values);
  const of = JSON.stringify(source);
  const refs = read?.of === of ? read.refs : null;
  const preview = useMemo(
    () => (refs === null ? null : previewRules(rules.map(namingOf), refs.items)),
    [refs, rules],
  );
  const left =
    preview === null
      ? []
      : [
          preview.left.branches > 0 && t("preview.branches", { count: preview.left.branches }),
          preview.left.tags > 0 && t("preview.tags", { count: preview.left.tags }),
        ].filter(Boolean);
  const recipe: ImageRecipe = { dockerfile: dockerfile || "Dockerfile", context: context || "/", stage };

  const look = async () => {
    setFailure(null);
    try {
      const found = await imagesApi.preview(project, {
        ...(image === null ? {} : { image }),
        source,
        rules: [],
      });
      setRead({ of, refs: found.refs });
    } catch (cause) {
      setRead(null);
      setFailure(errorMessage(cause, t));
    }
  };

  return (
    <section className="grid grid-cols-1 gap-4" aria-label={t("rules.title")}>
      <SectionIntro pictogram="deployment" title={t("rules.title")} description={t("rules.hint")} />
      <RulesEditor
        rules={rules}
        onChange={(next) => form.set("rules", next)}
        recipe={recipe}
        preview={preview}
        problems={problems}
        onReveal={onReveal}
      />
      <div className="grid grid-cols-1 gap-2 border-t pt-4">
        <div className="flex flex-wrap items-center gap-3">
          <Button onClick={look}>{t(preview === null ? "preview.label" : "preview.again")}</Button>
          <p className="min-w-0 flex-1 basis-60 text-xs text-muted">{t("preview.hint")}</p>
        </div>
        {failure !== null && <FormBanner title={t("preview.failed")}>{failure}</FormBanner>}
        {preview !== null && refs !== null && (
          <div className="grid grid-cols-1 gap-2 text-sm" aria-live="polite">
            {preview.clashes.length > 0 && (
              <FormBanner tone="warning" title={t("preview.clashes")}>
                <ul className="grid grid-cols-1 gap-0.5">
                  {preview.clashes.map(({ name, refs: same }) => (
                    <li key={name}>
                      <span className="font-mono text-xs">{`${name} ← ${same.join(", ")}`}</span>
                    </li>
                  ))}
                </ul>
              </FormBanner>
            )}
            <p>{left.length === 0 ? t("preview.all") : t("preview.left", { what: left.join(" · ") })}</p>
            {preview.left.examples.length > 0 && (
              <p className="font-mono text-xs text-muted wrap-anywhere">
                {preview.left.examples.map(({ name }) => name).join(", ")}
              </p>
            )}
            {refs.cut && <p className="text-xs text-muted">{t("preview.cut")}</p>}
          </div>
        )}
      </div>
      <Switch
        checked={watch}
        onCheckedChange={(checked) => form.set("watch", checked)}
        label={t("form.watch")}
        hint={t("form.watchHint")}
      />
    </section>
  );
}

/** Everything of an image that is saved together, for a new one as for one that exists. */
export function ImageFields({
  form,
  problems,
  project,
  settings,
  admin,
  github,
}: {
  form: ImageForm;
  problems: DraftProblems;
  project: string;
  /** Null for a new image. */
  settings: ImageSettings | null;
  admin: boolean;
  /** Whether the panel has an account on GitHub. */
  github: boolean;
}) {
  const { t } = useTranslation(["images", "common"]);
  const image = settings?.name ?? null;
  // What is typed while the values are on their way stays.
  const latest = useRef(form.values);
  useEffect(() => {
    latest.current = form.values;
  });
  const reveal = async () => {
    if (image === null) {
      return;
    }
    try {
      const revealed = await imagesApi.revealArguments(project, image);
      const { arguments: own, rules } = withArguments(latest.current, revealed);
      form.set("arguments", own);
      form.set("rules", rules);
    } catch (failure) {
      toast.error(t("form.notRevealed"), errorMessage(failure, t));
    }
  };
  return (
    <>
      <SourceFields form={form} problems={problems} github={github} />
      <RecipeFields
        form={form}
        problems={problems}
        admin={admin}
        lostServer={settings?.lostServer ?? null}
        onReveal={reveal}
      />
      <RegistryFields form={form} problems={problems} admin={admin} settings={settings} />
      <RuleFields form={form} problems={problems} project={project} image={image} onReveal={reveal} />
    </>
  );
}
