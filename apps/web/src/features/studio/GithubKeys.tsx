import {
  GITHUB_HOST,
  gitHostLabel,
  gitHostName,
  type StudioGithubKey,
  type StudioGithubKeyCheck,
} from "@opsifier/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { KeyRound, Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { isApiError } from "../../lib/api";
import { errorMessage, useForm } from "../../lib/forms";
import {
  Button,
  ConfirmDialog,
  Dialog,
  ErrorState,
  Field,
  FormBanner,
  Input,
  Select,
  Skeleton,
  toast,
} from "../../ui";
import { studioApi, studioGithubKeysQuery } from "./api";

/** What a key opens, as the list and the messages say it: everything on a server of its own has no name. */
const opens = ({ host, owner }: Pick<StudioGithubKey, "host" | "owner">): string =>
  owner === "" ? host : host === GITHUB_HOST ? owner : `${gitHostLabel(host)}/${owner}`;

/** A day as a date field gives it, for the API: the start of it. */
const startOf = (day: string): string | null => (day === "" ? null : `${day}T00:00:00.000Z`);

/**
 * The Studio's Git keys: a token for each account, group or repository the Studio works on, whichever host
 * it is on. Tokens go in and never come back.
 */
export function GithubKeysSection({ ownAgents }: { ownAgents: boolean }) {
  const { t } = useTranslation(["studio", "common"]);
  const { data, isPending, isError, error, refetch } = useQuery(studioGithubKeysQuery);
  const [adding, setAdding] = useState(false);

  return (
    <section className="grid max-w-[620px] gap-3 border-t pt-5" aria-labelledby="studio-github-keys-title">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-[min(100%,20rem)] flex-1">
          <h3 id="studio-github-keys-title" className="font-medium">
            {t("githubKeys.title")}
          </h3>
          <p className="mt-1 text-sm text-muted">{t("githubKeys.description")}</p>
          {!ownAgents && <p className="mt-1 text-sm text-muted">{t("githubKeys.ownOnly")}</p>}
        </div>
        <Button icon={<Plus aria-hidden="true" className="size-4" />} onClick={() => setAdding(true)}>
          {t("githubKeys.add")}
        </Button>
      </div>
      {isPending ? (
        <Skeleton className="h-16" />
      ) : isError ? (
        <ErrorState message={errorMessage(error, t)} onRetry={() => refetch()} />
      ) : data.keys.length === 0 ? (
        <p className="text-sm text-muted">{t("githubKeys.none")}</p>
      ) : (
        <ul className="border-y">
          {data.keys.map((key) => (
            <KeyRow key={key.id} githubKey={key} />
          ))}
        </ul>
      )}
      {adding && <AddKeyDialog onClose={() => setAdding(false)} />}
    </section>
  );
}

function KeyRow({ githubKey }: { githubKey: StudioGithubKey }) {
  const { t } = useTranslation(["studio", "common"]);
  const queryClient = useQueryClient();
  const [replacing, setReplacing] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [checking, setChecking] = useState(false);
  const [asking, setAsking] = useState(false);
  const refresh = () => queryClient.invalidateQueries({ queryKey: studioGithubKeysQuery.queryKey });
  const github = githubKey.host === GITHUB_HOST;
  const host = gitHostLabel(githubKey.host);
  const name = opens(githubKey);

  const check = async () => {
    setChecking(true);
    try {
      const result = await studioApi.checkGithubKey(githubKey.id);
      if (!github) {
        tellCheck(result, host, t);
      } else if (result.ok && result.repositories === 0) {
        // Often a token made for another owner: GitHub answers, with nothing to read.
        toast({
          title: t("githubKeys.noRepositories", { login: result.login ?? "?", owner: githubKey.owner }),
        });
      } else if (result.ok) {
        toast.success(
          result.repositories === null
            ? t("githubKeys.checked", { login: result.login ?? "?" })
            : t("githubKeys.checkedRepositories", {
                login: result.login ?? "?",
                count: result.repositories,
                owner: githubKey.owner,
              }),
        );
      } else {
        toast.error(result.message ?? t("githubKeys.checkFailed", { host }));
      }
      await refresh();
    } catch (reason) {
      if (isApiError(reason) && reason.code === "studio_key_repository_needed") {
        // Only its host knows what it opens, and it answers for one repository at a time.
        setAsking(true);
      } else {
        toast.error(errorMessage(reason, t));
      }
    } finally {
      setChecking(false);
    }
  };

  const remove = async () => {
    await studioApi.removeGithubKey(githubKey.id);
    toast.success(t("githubKeys.removed", { owner: name }));
    await refresh();
  };

  const day = (at: string) => new Date(at).toLocaleDateString();
  const until = githubKey.expiresAt === null ? null : day(githubKey.expiresAt);
  const detail =
    githubKey.valid === false
      ? t("githubKeys.refused", { host })
      : githubKey.checkedAt === null
        ? t("githubKeys.added", { date: day(githubKey.createdAt) })
        : github
          ? until === null
            ? t("githubKeys.tokenOf", { login: githubKey.login ?? "?" })
            : t("githubKeys.tokenOfUntil", { login: githubKey.login ?? "?", date: until })
          : t("githubKeys.checkedOn", { date: day(githubKey.checkedAt) });

  return (
    <li className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 border-b py-2.5 last:border-b-0">
      <KeyRound aria-hidden="true" className="size-4 text-muted" />
      <span className="grid min-w-0 gap-0.5">
        <span className="truncate font-mono text-sm">
          {githubKey.owner === "" ? t("githubKeys.everything", { host }) : githubKey.owner}
        </span>
        <span className="truncate text-xs text-muted">
          {[
            host,
            detail,
            ...(!github && until !== null ? [t("githubKeys.endsOn", { date: until })] : []),
          ].join(" · ")}
        </span>
      </span>
      <span className="flex items-center gap-1">
        <Button size="sm" variant="ghost" pending={checking} onClick={check}>
          {t("githubKeys.check")}
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setReplacing(true)}>
          {t("githubKeys.replace")}
        </Button>
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={t("githubKeys.remove", { owner: name })}
          onClick={() => setRemoving(true)}
        >
          <Trash2 aria-hidden="true" className="size-4" />
        </Button>
      </span>
      {replacing && <ReplaceKeyDialog githubKey={githubKey} onClose={() => setReplacing(false)} />}
      {asking && <CheckKeyDialog githubKey={githubKey} onClose={() => setAsking(false)} />}
      <ConfirmDialog
        open={removing}
        onOpenChange={setRemoving}
        title={t("githubKeys.removeTitle", { owner: name })}
        description={t(github ? "githubKeys.removeDescription" : "githubKeys.removeDescriptionOther")}
        confirmLabel={t("githubKeys.removeConfirm")}
        onConfirm={remove}
      />
    </li>
  );
}

/** What another host than GitHub answered about the repository a key was tried on. */
function tellCheck(result: StudioGithubKeyCheck, host: string, t: TFunction): void {
  const repository = result.repository ?? "";
  if (!result.ok) {
    toast.error(result.message ?? t("githubKeys.checkFailed", { host }));
  } else if (result.write === false) {
    toast({ title: t("githubKeys.checkedReadOnly", { host, repository }) });
  } else {
    toast.success(t("githubKeys.checkedWrite", { host, repository }));
  }
}

/** Tries a key on a repository that someone names. */
function CheckKeyDialog({ githubKey, onClose }: { githubKey: StudioGithubKey; onClose: () => void }) {
  const { t } = useTranslation(["studio", "common"]);
  const queryClient = useQueryClient();
  const host = gitHostLabel(githubKey.host);
  const form = useForm({
    t,
    initialValues: { repository: githubKey.owner === "" ? "" : `${githubKey.owner}/` },
    validate: (values) =>
      values.repository.trim() === "" ? { repository: t("add.repositoryRequired") } : {},
    onSubmit: async (values) => {
      const result = await studioApi.checkGithubKey(githubKey.id, values.repository.trim());
      tellCheck(result, host, t);
      await queryClient.invalidateQueries({ queryKey: studioGithubKeysQuery.queryKey });
      onClose();
    },
  });
  return (
    <Dialog
      open
      onOpenChange={(open) => !open && !form.pending && onClose()}
      size="sm"
      title={t("githubKeys.checkTitle", { owner: opens(githubKey) })}
      description={t("githubKeys.checkDescription", { host })}
      onSubmit={form.handleSubmit}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={form.pending}>
            {t("common:actions.cancel")}
          </Button>
          <Button type="submit" variant="primary" pending={form.pending}>
            {t("githubKeys.check")}
          </Button>
        </>
      }
    >
      <div className="grid gap-4">
        {form.banner && <FormBanner>{form.banner}</FormBanner>}
        <Field
          label={t("add.repository")}
          hint={t("githubKeys.checkRepositoryHint")}
          error={form.errors.repository}
        >
          <Input
            {...form.field("repository")}
            mono
            placeholder="team/site"
            autoComplete="off"
            spellCheck={false}
          />
        </Field>
      </div>
    </Dialog>
  );
}

/** The hosts everybody knows, each with its own words on what a token opens and how to make one. */
const HOSTS = { github: GITHUB_HOST, bitbucket: "bitbucket.org", gitlab: "gitlab.com" } as const;
type HostChoice = keyof typeof HOSTS | "other";
const HOST_CHOICES: readonly HostChoice[] = ["github", "bitbucket", "gitlab", "other"];

function AddKeyDialog({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation(["studio", "common"]);
  const queryClient = useQueryClient();
  const [kind, setKind] = useState<HostChoice>("github");
  const form = useForm({
    t,
    initialValues: { host: "", owner: "", username: "", token: "", expiresAt: "" },
    validate: (values) => ({
      ...(kind === "other" && !gitHostName.safeParse(values.host).success
        ? { host: t("githubKeys.hostRequired") }
        : {}),
      ...(kind !== "other" && values.owner.trim() === "" ? { owner: t("githubKeys.ownerRequired") } : {}),
      ...(values.token.trim() === "" ? { token: t("githubKeys.tokenRequired") } : {}),
    }),
    onSubmit: async (values) => {
      const added = await studioApi.addGithubKey({
        host: kind === "other" ? values.host.trim() : HOSTS[kind],
        owner: values.owner.trim(),
        username: kind === "other" && values.username.trim() !== "" ? values.username.trim() : null,
        token: values.token.trim(),
        // GitHub says when a token ends: the panel asks it each day.
        expiresAt: kind === "github" ? null : startOf(values.expiresAt),
      });
      await queryClient.invalidateQueries({ queryKey: studioGithubKeysQuery.queryKey });
      toast.success(t("githubKeys.addedDone", { owner: opens(added) }));
      onClose();
    },
  });

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && !form.pending && onClose()}
      size="sm"
      title={t("githubKeys.addTitle")}
      description={t(`githubKeys.steps.${kind}`)}
      onSubmit={form.handleSubmit}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={form.pending}>
            {t("common:actions.cancel")}
          </Button>
          <Button type="submit" variant="primary" pending={form.pending}>
            {t("githubKeys.addSubmit")}
          </Button>
        </>
      }
    >
      <div className="grid gap-4">
        {form.banner && <FormBanner>{form.banner}</FormBanner>}
        <Field label={t("githubKeys.host")} hint={t("githubKeys.hostHint")}>
          <Select
            value={kind}
            onValueChange={(value) => setKind(value as HostChoice)}
            options={HOST_CHOICES.map((choice) => ({
              value: choice,
              label: choice === "other" ? t("githubKeys.otherHost") : gitHostLabel(HOSTS[choice]),
            }))}
          />
        </Field>
        {kind === "other" && (
          <Field
            label={t("githubKeys.hostName")}
            hint={t("githubKeys.hostNameHint")}
            error={form.errors.host}
          >
            <Input
              {...form.field("host")}
              mono
              placeholder="git.example.com"
              autoComplete="off"
              spellCheck={false}
            />
          </Field>
        )}
        <Field
          label={t(kind === "github" ? "githubKeys.owner" : "githubKeys.scope")}
          hint={t(`githubKeys.scopeHints.${kind}`)}
          error={form.errors.owner}
          optional={kind === "other"}
        >
          <Input
            {...form.field("owner")}
            mono
            placeholder={kind === "github" ? "examplelabs" : "team/site"}
            autoComplete="off"
            spellCheck={false}
          />
        </Field>
        {kind === "other" && (
          <Field
            label={t("githubKeys.username")}
            hint={t("githubKeys.usernameHint")}
            error={form.errors.username}
            optional
          >
            <Input {...form.field("username")} mono autoComplete="off" spellCheck={false} />
          </Field>
        )}
        <Field label={t("githubKeys.token")} hint={t("githubKeys.tokenHint")} error={form.errors.token}>
          <Input {...form.field("token")} mono type="password" autoComplete="off" spellCheck={false} />
        </Field>
        {kind !== "github" && (
          <Field
            label={t("githubKeys.expiresAt")}
            hint={t("githubKeys.expiresAtHint")}
            error={form.errors.expiresAt}
            optional
          >
            <Input {...form.field("expiresAt")} type="date" />
          </Field>
        )}
      </div>
    </Dialog>
  );
}

function ReplaceKeyDialog({ githubKey, onClose }: { githubKey: StudioGithubKey; onClose: () => void }) {
  const { t } = useTranslation(["studio", "common"]);
  const queryClient = useQueryClient();
  const github = githubKey.host === GITHUB_HOST;
  const form = useForm({
    t,
    initialValues: { token: "", expiresAt: "" },
    validate: (values) => (values.token.trim() === "" ? { token: t("githubKeys.tokenRequired") } : {}),
    onSubmit: async (values) => {
      await studioApi.replaceGithubKey(githubKey.id, {
        token: values.token.trim(),
        expiresAt: github ? null : startOf(values.expiresAt),
      });
      await queryClient.invalidateQueries({ queryKey: studioGithubKeysQuery.queryKey });
      toast.success(t("githubKeys.replacedDone", { owner: opens(githubKey) }));
      onClose();
    },
  });

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && !form.pending && onClose()}
      size="sm"
      title={t("githubKeys.replaceTitle", { owner: opens(githubKey) })}
      onSubmit={form.handleSubmit}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={form.pending}>
            {t("common:actions.cancel")}
          </Button>
          <Button type="submit" variant="primary" pending={form.pending}>
            {t("githubKeys.replaceSubmit")}
          </Button>
        </>
      }
    >
      <div className="grid gap-4">
        {form.banner && <FormBanner>{form.banner}</FormBanner>}
        <Field label={t("githubKeys.token")} hint={t("githubKeys.tokenHint")} error={form.errors.token}>
          <Input {...form.field("token")} mono type="password" autoComplete="off" spellCheck={false} />
        </Field>
        {!github && (
          <Field
            label={t("githubKeys.expiresAt")}
            hint={t("githubKeys.expiresAtHint")}
            error={form.errors.expiresAt}
            optional
          >
            <Input {...form.field("expiresAt")} type="date" />
          </Field>
        )}
      </div>
    </Dialog>
  );
}
