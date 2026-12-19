import {
  actionEntry,
  type CheckRequest,
  checkHistory,
  profileDocument,
  requestChecks,
} from "@opsifier/contract";
import { useQuery } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { useTranslation } from "react-i18next";
import { api } from "../../lib/api";
import { Button, Field, Input, Select, Skeleton, toast } from "../../ui";
export function Checks({ project }: { project: string }) {
  const { t } = useTranslation("projects"),
    path = "/projects/" + project + "/checks";
  const [busy, setBusy] = useState(false);
  const [branch, setBranch] = useState("");
  const profile = useQuery({
    queryKey: ["projects", project, "profile"],
    queryFn: ({ signal }) => api.get(`/projects/${project}/profile`, { signal, schema: profileDocument }),
  });
  const q = useQuery({
    queryKey: ["checks", project],
    queryFn: ({ signal }) => api.get(path, { signal, schema: checkHistory }),
  });
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const mode = ((e.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null)?.value || "run";
    const extra = String(f.get("extra"));
    const body = requestChecks.safeParse({
      mode,
      branchId: f.get("branchId"),
      target: f.get("target"),
      service: f.get("service"),
      suite: ["suite", "all"].includes(extra),
      critical: ["critical", "all"].includes(extra),
    });
    if (!body.success) {
      toast.error(t("checks.failed"));
      return;
    }
    void perform(body.data);
  }
  async function perform(body: CheckRequest) {
    setBusy(true);
    try {
      let job = await api.post(path, { schema: actionEntry, body });
      while (["queued", "running"].includes(job.status)) {
        await new Promise((resolve) => setTimeout(resolve, 1800));
        job = await api.get("/actions/" + job.id, { schema: actionEntry });
      }
      const result = await q.refetch();
      if (!result.data?.items.some((v) => v.id === job.id)) toast.error(t("checks.failed"));
    } catch {
      toast.error(t("checks.failed"));
    } finally {
      setBusy(false);
    }
  }
  if (q.isError || profile.isError)
    return (
      <Button onClick={() => Promise.all([q.refetch(), profile.refetch()])}>{t("tracked.retry")}</Button>
    );
  if (!q.data || !profile.data) return <Skeleton className="h-12" />;
  const doc = profile.data;
  const sources = doc.branches.filter(
    (b) => doc.profile?.branches.includes(b.id) && doc.manifests.some((m) => m.id === b.id),
  );
  const active = sources.find((b) => b.id === branch) ?? (sources.length === 1 ? sources[0] : undefined);
  const manifest = doc.manifests.find((m) => m.id === active?.id);
  const ready =
    !!doc.profile && doc.profile.autonomy !== "paused" && doc.missing.length === 0 && sources.length > 0;
  const origins = Array.from(new Set(doc.profile?.targets.map((target) => target.origin)));
  return (
    <div className="grid gap-3 text-sm">
      {!ready ? (
        <p className="text-muted">{t("checks.needsProfile")}</p>
      ) : (
        <form className="grid gap-3 sm:grid-cols-2" onSubmit={submit}>
          <Field label={t("publication.sourceId")} hint={t("publication.branch")}>
            <Select
              required
              name="branchId"
              value={active?.id ?? ""}
              placeholder={t("publication.select")}
              onValueChange={setBranch}
              options={sources.map((b) => ({
                value: b.id,
                label: [b.provider, b.repository, b.branch].join(" · "),
              }))}
            />
          </Field>
          <Field label={t("checks.service")} hint={t("checks.serviceHint")}>
            <Input required name="service" />
          </Field>
          <Field label={t("checks.target")} hint={t("checks.targetHint")}>
            <Select
              required
              name="target"
              defaultValue="service"
              options={[
                { value: "service", label: t("checks.primary") },
                ...origins.map((value) => ({ value, label: value })),
              ]}
            />
          </Field>
          <Field label={t("checks.extra")} hint={t("checks.extraHint")}>
            <Select
              key={manifest?.commit + ":" + active?.id}
              name="extra"
              defaultValue="none"
              options={(["none", "suite", "critical", "all"] as const).map((value) => ({
                value,
                label: t(`checks.${value}`),
                disabled:
                  (["critical", "all"].includes(value) && !manifest?.manifest.critical) ||
                  (["suite", "all"].includes(value) && !manifest?.manifest.playwright?.readOnlySpecs.length),
              }))}
            />
          </Field>
          <div className="flex flex-wrap gap-2 sm:col-span-2">
            {(["baseline", "diff", "run"] as const).map((m) => (
              <Button type="submit" disabled={busy || !active} value={m} key={m}>
                {t(`checks.${m}`)}
              </Button>
            ))}
          </div>
        </form>
      )}
      {q.data.items.length === 0 && <p className="text-muted">{t("checks.empty")}</p>}
      {q.data?.items.slice(0, 10).map((r) => (
        <details key={r.id}>
          <summary className="cursor-pointer">
            {new Date(r.at).toLocaleString()} · {r.origin} · {t(`checks.${r.request.mode}`)} ·{" "}
            {!r.complete ? t("checks.incomplete") : r.passed ? t("checks.passed") : t("checks.issues")}
          </summary>
          {(["added", "known", "resolved"] as const).map((k) => (
            <p key={k}>
              {t(`checks.${k}`)} ({r[k].length}) {r[k].join(" · ")}
            </p>
          ))}
          <p className="break-all">
            {t("checks.report")} <code>{r.id}</code>
          </p>
          {r.baseline && (
            <p className="break-all">
              {t("checks.reference")} <code>{r.baseline}</code>
            </p>
          )}
          <p className="break-all">
            {r.request.service} · {r.commit}
          </p>
          {r.suiteId && (
            <p className="break-all">
              Playwright · <code>{r.suiteId}</code>
            </p>
          )}
          {r.criticalDigest && (
            <p className="break-all">
              {t("checks.fingerprint")} · <code>{r.criticalDigest}</code>
            </p>
          )}
          {r.execution && (
            <p className="break-all">
              {t("checks.execution")} · <code>{r.execution.id}</code>
            </p>
          )}
          {ready &&
            !r.execution &&
            sources.some((b) => b.id === r.request.branchId) &&
            doc.manifests.some((m) => m.id === r.request.branchId && m.commit === r.commit) &&
            (r.request.target === "service" || origins.includes(r.request.target)) && (
              <Button
                type="button"
                disabled={busy}
                onClick={() => perform({ ...r.request, mode: r.request.mode === "diff" ? "diff" : "run" })}
              >
                {t("checks.run")}
              </Button>
            )}
          <p className="whitespace-pre-line break-all">
            {r.observations.map((v) => `${v.path} · ${v.status} · ${v.ms} ms`).join("\n")}
          </p>
        </details>
      ))}
    </div>
  );
}
