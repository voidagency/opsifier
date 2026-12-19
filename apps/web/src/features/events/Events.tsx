import {
  type EvidencePage,
  eventKinds,
  eventState,
  evidenceCategory,
  evidencePage,
  evidencePageAfter,
  evidenceRetention,
  type MaintenanceEvent,
  subscriptionInput,
  vulnerabilitySeverity,
} from "@opsifier/contract";
import { useQuery } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { useTranslation } from "react-i18next";
import { api } from "../../lib/api";
import { Button, Field, Input, Select, Skeleton, toast } from "../../ui";

function saveFile(name: string, parts: string[], type: string) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob(parts, { type }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 3000);
}

export function Events({ project }: { project: string }) {
  const { t } = useTranslation("projects");
  const [busy, setBusy] = useState(false);
  const path = "/projects/" + project + "/events";
  const q = useQuery({
    queryKey: ["events", project],
    queryFn: ({ signal }) => api.get(path, { schema: eventState, signal }),
    refetchInterval: 30000,
  });
  async function run(fn: () => Promise<unknown>) {
    setBusy(true);
    try {
      await fn();
      await q.refetch();
    } catch {
      toast.error(t("events.error"));
    } finally {
      setBusy(false);
    }
  }
  function subscribe(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget,
      f = new FormData(form);
    const field = form.elements.namedItem("secret");
    if (field instanceof HTMLInputElement) field.value = "";
    void run(async () => {
      const body = subscriptionInput.parse({ ...Object.fromEntries(f), types: f.getAll("types") });
      await api.post(path, { body, schema: eventState });
      form.reset();
    });
  }
  function retain(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    if (window.confirm(t("events.confirmRetention")))
      void run(() =>
        api.put(path + "/server-retention", {
          schema: eventState,
          body: evidenceRetention.parse(Object.fromEntries([...f].map(([k, v]) => [k, Number(v)]))),
        }),
      );
  }
  function download(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const category = String(new FormData(e.currentTarget).get("category"));
    void run(async () => {
      let after: number | null = 0;
      const parts: string[] = [];
      do {
        const page: EvidencePage = await api.get(path + "/evidence/" + category, {
          query: { after },
          schema: evidencePage,
        });
        if (!evidencePageAfter(after).safeParse(page).success) {
          toast.error(t("events.invalidPage"));
          return;
        }
        parts.push(page.jsonl);
        after = page.next;
      } while (after !== null);
      saveFile(`${project}-${category}.jsonl`, parts, "application/x-ndjson");
    });
  }
  function reportPath(event: MaintenanceEvent) {
    const base = `/projects/${project}`;
    const suffix = `?reference=${encodeURIComponent(event.data.reference)}`;
    const branch = `${base}/tracked-branches/${encodeURIComponent(event.data.source ?? "")}`;
    return [`${base}/checks`, `${branch}/history`, `${branch}/exceptions`].find(
      (candidate) => event.evidence === `/api/v1${candidate}${suffix}`,
    );
  }
  async function downloadReport(event: MaintenanceEvent) {
    const endpoint = reportPath(event);
    if (!endpoint) return;
    const { reference } = event.data;
    const { items } = await api.get<{ items: { id: string }[] }>(endpoint, { query: { reference } });
    if (items.length !== 1 || items[0]?.id !== reference) {
      toast.error(t("events.unavailable"));
      return;
    }
    saveFile(`${project}-${reference}.json`, [JSON.stringify(items[0], null, 2)], "application/json");
  }
  if (q.isError) return <p>{t("events.error")}</p>;
  if (!q.data) return <Skeleton className="h-16" />;
  const state = q.data;
  return (
    <div className="grid gap-4 text-sm">
      {state.subscriptions.map((s) => (
        <div key={s.id} className="flex flex-wrap items-center gap-2">
          <strong>{s.host}</strong> · {s.minimum} · {s.types.join(", ")}
          <Button
            variant="danger"
            disabled={busy}
            onClick={() => {
              if (window.confirm(t("events.confirm"))) void run(() => api.delete(path + "/" + s.id));
            }}
          >
            {t("events.remove")}
          </Button>
        </div>
      ))}
      <form className="grid gap-3 sm:grid-cols-2" onSubmit={subscribe}>
        <Field label={t("events.address")} hint={t("events.addressHint")}>
          <Input required type="url" name="endpoint" />
        </Field>
        <Field label={t("events.secret")} hint={t("events.secretHint")}>
          <Input
            required
            type="password"
            name="secret"
            autoComplete="new-password"
            minLength={32}
            maxLength={512}
          />
        </Field>
        <Field label={t("events.filter")} hint={t("events.filterHint")}>
          <Select
            name="minimum"
            defaultValue="unknown"
            options={vulnerabilitySeverity.options.map((value) => ({ value, label: value }))}
          />
        </Field>
        <fieldset className="sm:col-span-2">
          <legend>{t("events.types")}</legend>
          <p className="text-muted">{t("events.typesHint")}</p>
          <div className="grid gap-1 sm:grid-cols-2">
            {eventKinds.options.map((v) => (
              <label key={v}>
                <input type="checkbox" name="types" value={v} /> {v}
              </label>
            ))}
          </div>
        </fieldset>
        <div>
          <Button type="submit" disabled={busy}>
            {t("events.send")}
          </Button>
        </div>
      </form>
      <details>
        <summary className="cursor-pointer">
          {t("events.deliveries")} ({state.deliveries.length})
        </summary>
        {state.deliveries.map((d) => (
          <div key={d.id} className="flex flex-wrap items-center gap-2 py-1">
            {new Date(d.event.at).toLocaleString()} · {d.event.type} ·{" "}
            {state.subscriptions.find((s) => s.id === d.subscriptionId)?.host} · {t(`events.${d.state}`)} (
            {d.attempts}){" "}
            {reportPath(d.event) && (
              <Button disabled={busy} onClick={() => run(() => downloadReport(d.event))}>
                {t("events.evidence")}
              </Button>
            )}
            <Button
              disabled={busy}
              onClick={() =>
                run(() => api.post(path + "/deliveries/" + d.id + "/resend", { schema: eventState }))
              }
            >
              {t("events.retry")}
            </Button>
          </div>
        ))}
      </details>
      <details>
        <summary className="cursor-pointer">{t("events.days")}</summary>
        <form
          className="mt-3 grid gap-3 sm:grid-cols-2"
          key={JSON.stringify(state.retention)}
          onSubmit={retain}
        >
          {evidenceRetention.keyof().options.map((k) => (
            <Field key={k} label={t(`events.${k}`)} hint={t("events.dayHint")}>
              <Input type="number" name={k} required min={30} max={3650} defaultValue={state.retention[k]} />
            </Field>
          ))}
          <div className="self-end">
            <Button type="submit" disabled={busy}>
              {t("events.retain")}
            </Button>
          </div>
        </form>
      </details>
      <form onSubmit={download} className="flex flex-wrap items-end gap-3">
        <Field label={t("events.category")} hint={t("events.scope")}>
          <Select
            name="category"
            defaultValue="executions"
            options={evidenceCategory.options.map((value) => ({ value, label: t(`events.${value}`) }))}
          />
        </Field>
        <Button type="submit" disabled={busy}>
          {t("events.export")}
        </Button>
      </form>
    </div>
  );
}
