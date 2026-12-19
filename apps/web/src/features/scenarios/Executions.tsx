import {
  type ScenarioRun,
  scenarioArchive,
  scenarioList,
  scenarioRun,
  startScenario,
} from "@opsifier/contract";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { api } from "../../lib/api";
import { Button, Field, Input, Skeleton, Textarea, toast } from "../../ui";
import { useProjectRole } from "../auth/identity";

function download(name: string, body: Blob) {
  const a = document.createElement("a");
  a.download = name;
  a.href = URL.createObjectURL(body);
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 3000);
}
export function Executions({ project }: { project: string }) {
  const { t } = useTranslation("projects");
  const role = useProjectRole(project);
  const admin = role === "admin";
  const [busy, setBusy] = useState(false);
  const [comments, setComments] = useState<Record<string, string>>({});
  const path = `/projects/${project}/executions`;
  const result = useQuery({
    queryKey: ["executions", project],
    enabled: !!role && role !== "viewer",
    queryFn: ({ signal }) => api.get(path, { schema: scenarioList, signal }),
    refetchInterval: (q) => (q.state.data?.items.some((r) => !r.finishedAt) ? 5000 : false),
  });
  if (!role || role === "viewer") return <p>{t("runs.denied")}</p>;
  async function perform(task: () => Promise<unknown>) {
    setBusy(true);
    try {
      await task();
      await result.refetch();
    } catch {
      toast.error(t("runs.failedRequest"));
    } finally {
      setBusy(false);
    }
  }
  const control = (r: ScenarioRun, mode: "resume" | "abandon") =>
    perform(() => api.post(`${path}/${r.id}/control`, { schema: scenarioRun, body: { mode } }));
  const decide = (r: ScenarioRun, approve: boolean) =>
    perform(() =>
      api.post(`${path}/${r.id}/decision`, {
        schema: scenarioRun,
        body: { approve, comment: comments[r.id] },
      }),
    );
  const save = (r: ScenarioRun, journal = false) =>
    perform(async () => {
      const file = await api.get(`${path}/${r.id}/evidence`, { schema: scenarioArchive });
      if (journal) download(r.id + ".jsonl", new Blob([file.jsonl], { type: "application/x-ndjson" }));
      else
        download(
          file.name,
          new Blob([Uint8Array.from(atob(file.gzipBase64), (c) => c.charCodeAt(0))], {
            type: "application/gzip",
          }),
        );
    });
  if (result.isPending) return <Skeleton className="h-12" />;
  if (result.isError) return <Button onClick={() => result.refetch()}>{t("runs.refresh")}</Button>;
  return (
    <div className="grid gap-3 text-sm">
      {admin && (
        <details>
          <summary className="cursor-pointer font-medium">{t("runs.new")}</summary>
          <form
            className="mt-3 grid gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              const data = new FormData(event.currentTarget);
              void perform(async () =>
                api.post(path, {
                  schema: scenarioRun,
                  body: startScenario.parse(JSON.parse(String(data.get("request")))),
                }),
              );
            }}
          >
            <details>
              <summary className="cursor-pointer">{t("runs.custom")}</summary>
              <p className="my-2 text-muted">{t("runs.customHint")}</p>
              <pre className="overflow-auto">
                {JSON.stringify(
                  {
                    kind: "custom",
                    key: "preview-1",
                    service: "web",
                    branchId: "replace-me",
                    recipe: { name: "preview", steps: ["survey", "approval", "checks"], target: "staging" },
                  },
                  null,
                  2,
                )}
              </pre>
            </details>
            <Field label={t("runs.definition")} hint={t("runs.hint")}>
              <Textarea
                mono
                name="request"
                rows={7}
                required
                defaultValue={JSON.stringify(
                  { kind: "post-deploy-checks", key: "", service: "", branchId: "" },
                  null,
                  2,
                )}
              />
            </Field>
            <Button type="submit" disabled={busy}>
              {t("runs.launch")}
            </Button>
          </form>
        </details>
      )}
      {!result.data.items.length && <p className="text-muted">{t("runs.empty")}</p>}
      {result.data.items.map((r) => (
        <details key={r.id} className="min-w-0 rounded-sm border p-3">
          <summary className="cursor-pointer break-words">
            {t(`runs.${r.state}`)} · {r.input.recipe?.name ?? r.input.kind} · {r.input.service} ·{" "}
            {r.startedAt.slice(0, 16)}
          </summary>
          <div className="mt-3 grid gap-3">
            <code className="break-all">
              {project}/{r.id} {r.reason}
            </code>
            <pre className="max-h-52 overflow-auto text-xs">{JSON.stringify(r.input, null, 2)}</pre>
            <ol>
              {r.steps.map((s) => (
                <li key={s.key} className="min-w-0 border-t py-2">
                  <strong>{t(`runs.step.${s.type}`)}</strong> · {t(`runs.${s.status}`)}{" "}
                  {s.status === "waiting" && s.deadline}
                  <pre className="max-h-32 overflow-auto text-xs">{JSON.stringify(s.evidence, null, 2)}</pre>
                </li>
              ))}
            </ol>
            {r.steps.some((s) => s.type === "approval" && s.status === "waiting") && (
              <>
                <Field label={t("runs.comment")} hint={t("runs.reason")}>
                  <Input
                    maxLength={400}
                    value={comments[r.id] ?? ""}
                    onChange={(event) => setComments({ ...comments, [r.id]: event.target.value })}
                  />
                </Field>
                <div className="flex gap-2">
                  {[true, false].map((approve) => (
                    <Button
                      key={String(approve)}
                      variant={approve ? "primary" : "secondary"}
                      disabled={busy || !comments[r.id]?.trim()}
                      onClick={() => decide(r, approve)}
                    >
                      {t(approve ? "runs.accept" : "runs.refuse")}
                    </Button>
                  ))}
                </div>
              </>
            )}
            <div className="flex flex-wrap gap-2">
              {admin &&
                !r.finishedAt &&
                r.state !== "cleaning" &&
                (r.state === "review" ? (
                  <Button size="sm" disabled={busy} onClick={() => control(r, "resume")}>
                    {t("runs.resume")}
                  </Button>
                ) : (
                  <Button size="sm" disabled={busy} onClick={() => control(r, "abandon")}>
                    {t("runs.abandon")}
                  </Button>
                ))}
              <Button size="sm" disabled={busy} onClick={() => save(r)}>
                {t("runs.export")}
              </Button>
              <Button size="sm" disabled={busy} onClick={() => save(r, true)}>
                JSONL
              </Button>
            </div>
          </div>
        </details>
      ))}
    </div>
  );
}
