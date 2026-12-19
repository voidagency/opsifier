import { grantRequest, profileDocument, publicationProvider, publicationState } from "@opsifier/contract";
import { useQuery } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { useTranslation } from "react-i18next";
import { api } from "../../lib/api";
import { Button, Field, Input, Select, Skeleton, toast } from "../../ui";
export function Publication({ project }: { project: string }) {
  const { t } = useTranslation("projects"),
    path = "/projects/" + project + "/publication";
  const [busy, setBusy] = useState(false);
  const [sourceId, setSourceId] = useState("");
  const [accountKind, setAccountKind] = useState("bitbucket-repository");
  const profile = useQuery({
    queryKey: ["projects", project, "profile"],
    queryFn: ({ signal }) => api.get(`/projects/${project}/profile`, { signal, schema: profileDocument }),
  });
  const q = useQuery({
    queryKey: ["publication", project],
    queryFn: ({ signal }) => api.get(path, { signal, schema: publicationState }),
  });
  async function perform(action: () => Promise<unknown>) {
    setBusy(true);
    try {
      await action();
      await q.refetch();
    } catch {
      toast.error(t("publication.invalid"));
    } finally {
      setBusy(false);
    }
  }
  function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const raw = Object.fromEntries(new FormData(form));
    const secret = form.elements.namedItem("credential");
    if (secret instanceof HTMLInputElement) secret.value = "";
    void perform(async () => {
      const body = grantRequest.parse({
        ...raw,
        username: raw.username || undefined,
        prefixes: String(raw.prefixes).trim().split(/\s+/),
        expiresAt: new Date(String(raw.expiresAt)).toISOString(),
      });
      await api.put(path, { body, schema: publicationState });
      form.reset();
      setSourceId("");
    });
  }
  if (q.isError || profile.isError)
    return (
      <Button onClick={() => Promise.all([q.refetch(), profile.refetch()])}>{t("tracked.retry")}</Button>
    );
  if (!q.data || !profile.data) return <Skeleton className="h-12" />;
  const branches = profile.data.branches.filter((b) => publicationProvider.safeParse(b.provider).success);
  const sources = branches.map((b) => ({
    value: b.id,
    label: [b.provider, b.repository, b.branch].join(" · "),
    disabled: Date.parse(b.expiresAt) <= Date.now(),
  }));
  const current = branches.find((b) => b.id === sourceId);
  const kind = current?.provider === "bitbucket" ? accountKind : "github-installation";
  const merge = profile.data.profile?.merge;
  return (
    <div className="grid gap-4 text-sm">
      {merge && (
        <p>
          {t("profile.merge")} · {t(`profile.${merge}`)}
        </p>
      )}
      {q.data.grants
        .filter((g) => branches.some((b) => b.id === g.sourceId))
        .map((g) => (
          <div key={g.sourceId} className="flex flex-wrap items-center gap-2">
            <strong>{g.account}</strong> {t(`publication.${g.kind}`)} ·{" "}
            {sources.find((s) => s.value === g.sourceId)?.label} · {g.prefixes.join(" ")} ·{" "}
            {new Date(g.expiresAt).toLocaleString()}{" "}
            <Button
              variant="danger"
              disabled={busy}
              onClick={() => perform(() => api.delete(path + "/" + g.sourceId))}
            >
              {t("publication.revoke")}
            </Button>
          </div>
        ))}
      {!sources.some((s) => !s.disabled) ? (
        <p className="text-muted">{t("publication.empty")}</p>
      ) : (
        <form onSubmit={save} className="grid gap-3 sm:grid-cols-2">
          <Field label={t("publication.sourceId")} hint={t("publication.branch")}>
            <Select
              required
              disabled={busy}
              name="sourceId"
              value={current?.id ?? ""}
              placeholder={t("publication.select")}
              options={sources}
              onValueChange={(v) => {
                setSourceId(v);
                setAccountKind("bitbucket-repository");
              }}
            />
          </Field>
          <Field label={t("publication.account")} hint={t("publication.accountHint")}>
            <Input required name="account" />
          </Field>
          <Field label={t("publication.kind")} hint={t("publication.hint")}>
            <Select
              name="kind"
              value={kind}
              disabled={!current || busy}
              onValueChange={setAccountKind}
              options={grantRequest.shape.kind.options
                .filter((v) => (v === "github-installation") === (current?.provider !== "bitbucket"))
                .map((value) => ({ label: t(`publication.${value}`), value }))}
            />
          </Field>
          {kind === "bitbucket-account" && (
            <Field label={t("publication.username")} hint={t("publication.login")}>
              <Input required name="username" />
            </Field>
          )}
          <Field label={t("publication.prefixes")} hint={t("publication.list")}>
            <Input required name="prefixes" defaultValue="security/* opsifier/*" />
          </Field>
          <Field label={t("publication.expiresAt")} hint={t("publication.until")}>
            <Input required type="datetime-local" name="expiresAt" />
          </Field>
          <Field label={t("publication.credential")} hint={t("publication.hint")}>
            <Input
              key={sourceId + kind}
              required
              disabled={!current || busy}
              type="password"
              autoComplete="new-password"
              name="credential"
            />
          </Field>
          <div className="self-end">
            <Button type="submit" disabled={!current || busy}>
              {t("publication.save")}
            </Button>
          </div>
        </form>
      )}
      {q.data.pulls.map((p) => (
        <a
          className="underline"
          key={p.advisory}
          href={
            (p.provider === "github" ? "https://github.com/" : "https://bitbucket.org/") +
            p.repository +
            (p.provider === "github" ? "/pull/" : "/pull-requests/") +
            p.id
          }
        >
          {p.advisory} · {p.repository} #{p.id} · {t(`publication.${p.state}`)}
        </a>
      ))}
    </div>
  );
}
