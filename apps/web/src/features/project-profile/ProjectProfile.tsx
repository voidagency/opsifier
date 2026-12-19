import {
  autonomy,
  mergePolicy,
  type ProfileDocument,
  panelProfile,
  profileDocument,
  validatedManifest,
} from "@opsifier/contract";
import { useQuery } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { useTranslation } from "react-i18next";
import { api } from "../../lib/api";
import { Button, Field, Input, Select, Skeleton, Textarea, toast } from "../../ui";

const pair = "grid gap-3 sm:grid-cols-2";
function Editor({ doc, refresh }: { doc: ProfileDocument; refresh: () => Promise<unknown> }) {
  const { t } = useTranslation("projects");
  const path = `/projects/${doc.projectName}/profile`;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const {
    autonomy: level,
    merge,
    decisionSource,
    decidedOn,
    supervisor,
    host,
    branches,
    ...rules
  } = doc.profile ?? {
    autonomy: "paused",
    merge: "green",
    decisionSource: "",
    decidedOn: new Date().toISOString().slice(0, 10),
    supervisor: "",
    host: "",
    branches: [],
    approvers: { role: "admin", userIds: [] },
    windows: [],
    blackouts: [],
    targets: [{ role: "staging", origin: "", hosting: "control_panel", accessRef: "" }],
    trackerProjects: [],
    cdn: null,
    hazards: [],
  };
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    setBusy(true);
    setError("");
    try {
      const parsed = panelProfile.safeParse({
        ...JSON.parse(String(data.get("rules"))),
        ...Object.fromEntries(
          ["autonomy", "merge", "decidedOn", "decisionSource", "supervisor", "host"].map((name) => [
            name,
            data.get(name),
          ]),
        ),
        branches: data.getAll("branches"),
      });
      if (!parsed.success) {
        setError([t("profile.invalid"), ...parsed.error.issues.map((i) => i.path.join("."))].join(" "));
        return;
      }
      await api.put(path, { body: parsed.data, schema: profileDocument });
      toast.success(t("profile.saved"));
      await refresh();
    } catch {
      setError(t("profile.invalid"));
    } finally {
      setBusy(false);
    }
  }
  async function read(id: string) {
    setBusy(true);
    setError("");
    try {
      await api.post(`${path}/manifests/${id}`, { schema: validatedManifest });
      toast.success(t("profile.valid"));
    } catch {
      setError(t("profile.refused"));
    } finally {
      setBusy(false);
      await refresh();
    }
  }
  return (
    <form onSubmit={save} className="grid gap-4 text-sm">
      {!!doc.missing.length && (
        <p className="break-words text-muted">
          {t("profile.missing")} {doc.missing.join(", ")}
        </p>
      )}
      <div className={pair}>
        <Field label={t("profile.autonomy")} hint={t("profile.autonomyHint")}>
          <Select
            name="autonomy"
            defaultValue={level}
            options={autonomy.options.map((value) => ({ value, label: t(`profile.${value}`) }))}
          />
        </Field>
        <Field label={t("profile.merge")} hint={t("profile.mergeHint")}>
          <Select
            name="merge"
            defaultValue={merge}
            options={mergePolicy.options.map((value) => ({ value, label: t(`profile.${value}`) }))}
          />
        </Field>
        <Field label={t("profile.decidedOn")} hint={t("profile.dateHint")}>
          <Input required type="date" name="decidedOn" defaultValue={decidedOn} />
        </Field>
        <Field label={t("profile.source")} hint={t("profile.reference")}>
          <Input required name="decisionSource" defaultValue={decisionSource} />
        </Field>
        <Field label={t("profile.supervisor")} hint={t("profile.reference")}>
          <Input required name="supervisor" defaultValue={supervisor} />
        </Field>
        <Field label={t("profile.host")} hint={t("profile.reference")}>
          <Input required name="host" defaultValue={host} />
        </Field>
      </div>
      <fieldset className="grid gap-3">
        <legend className="mb-2 font-medium">{t("profile.branches")}</legend>
        {!doc.branches.length && <p>{t("profile.link")}</p>}
        {doc.branches.map((b) => {
          const m = doc.manifests.find((v) => v.id === b.id);
          return (
            <div key={b.id} className="grid gap-2 rounded-sm border p-3">
              <label className="break-all">
                <input
                  type="checkbox"
                  name="branches"
                  value={b.id}
                  defaultChecked={branches.includes(b.id)}
                />{" "}
                {b.provider} · {b.repository}@{b.branch}
              </label>
              <Button
                type="button"
                className="justify-self-start"
                size="sm"
                disabled={busy}
                onClick={() => read(b.id)}
              >
                {t("profile.read")}
              </Button>
              {m && (
                <details>
                  <summary className="cursor-pointer">
                    <code>{m.commit.slice(0, 12)}</code>
                  </summary>
                  <pre className="max-h-60 overflow-auto text-xs">{JSON.stringify(m.manifest, null, 2)}</pre>
                </details>
              )}
            </div>
          );
        })}
      </fieldset>
      <Field label={t("profile.rules")} hint={t("profile.rulesHint")}>
        <Textarea name="rules" mono rows={13} required defaultValue={JSON.stringify(rules, null, 2)} />
      </Field>
      {error && (
        <p className="text-bad" role="alert">
          {error}
        </p>
      )}
      <div className="flex flex-wrap gap-3">
        <Button type="submit" variant="primary" disabled={busy || !doc.branches.length}>
          {t("profile.save")}
        </Button>
        <Button
          type="button"
          onClick={() => {
            const url = URL.createObjectURL(
              new Blob([JSON.stringify(doc, null, 2)], { type: "application/json" }),
            );
            const a = document.createElement("a");
            a.href = url;
            a.download = `${doc.projectName}-profile.json`;
            a.click();
            setTimeout(() => URL.revokeObjectURL(url), 3000);
          }}
        >
          {t("profile.export")}
        </Button>
      </div>
    </form>
  );
}
export function ProjectProfile({ project }: { project: string }) {
  const { t } = useTranslation("projects");
  const query = useQuery({
    queryKey: ["projects", project, "profile"],
    queryFn: ({ signal }) => api.get(`/projects/${project}/profile`, { signal, schema: profileDocument }),
  });
  if (query.isPending) return <Skeleton className="h-10" />;
  if (query.isError) return <Button onClick={() => query.refetch()}>{t("tracked.retry")}</Button>;
  return <Editor key={project} doc={query.data} refresh={query.refetch} />;
}
