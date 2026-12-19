import { type MaintenanceReport, type MaintenanceRequest, maintenanceReport } from "@opsifier/contract";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { api } from "../../lib/api";
import { Button, Input, toast } from "../../ui";
export function Maintenance({ project }: { project: string }) {
  const { t } = useTranslation("projects");
  const [report, setReport] = useState<MaintenanceReport>();
  const [order, setOrder] = useState("");
  const [busy, setBusy] = useState(false);
  async function send(body: MaintenanceRequest) {
    setBusy(true);
    try {
      setReport(await api.post("/projects/" + project + "/maintenance", { body, schema: maintenanceReport }));
    } catch {
      setReport(undefined);
      toast.error(t("maintenance.error"));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="grid gap-3 text-sm">
      <Button disabled={busy} onClick={() => send({ op: "preview" })}>
        {t("maintenance.preview")}
      </Button>
      {report && (
        <>
          <p>{report.preview.blockers.length ? t("maintenance.blocked") : t("maintenance.review")}</p>
          {report.preview.blockers.length > 0 && (
            <ul className="list-disc pl-5">
              {report.preview.blockers.map((reason) => (
                <li key={reason}>{t("maintenance.reasons." + reason, { defaultValue: reason })}</li>
              ))}
            </ul>
          )}
          <div className="flex flex-wrap gap-2">
            {report.rules.map((rule) => (
              <Button key={rule} disabled={busy} onClick={() => send({ op: "evaluate", rule })}>
                {t("maintenance.evaluate")} · {rule}
              </Button>
            ))}
          </div>
          {!report.preview.blockers.length && (
            <div className="grid gap-2">
              <label htmlFor="staging-order">
                {t("maintenance.order")}
                <Input id="staging-order" value={order} onChange={(e) => setOrder(e.target.value)} />
              </label>
              <Button
                disabled={!order || busy}
                onClick={() => {
                  if (window.confirm(t("maintenance.confirm"))) {
                    void send({ op: "start", order, plan: report.preview.id });
                    setOrder("");
                  }
                }}
              >
                {t("maintenance.start")}
              </Button>
            </div>
          )}
          {report.copies.map((run) => (
            <details key={run.id}>
              <summary className="cursor-pointer break-words">
                {run.plan.target} · {run.state} · {run.phase} · {run.expiresAt}
              </summary>
              <pre className="whitespace-pre-wrap break-all">{JSON.stringify(run, null, 2)}</pre>
              <div className="flex flex-wrap gap-2">
                <Button disabled={busy} onClick={() => send({ op: "status", id: run.id })}>
                  {t("maintenance.refresh")}
                </Button>
                {run.state === "review" && (
                  <Button disabled={busy} onClick={() => send({ op: "resume", id: run.id })}>
                    {t("maintenance.resume")}
                  </Button>
                )}
                {run.state !== "removed" && (
                  <Button
                    disabled={busy}
                    onClick={() => {
                      if (window.confirm(t("maintenance.removeConfirm")))
                        void send({ op: "cancel", id: run.id });
                    }}
                  >
                    {t("maintenance.remove")}
                  </Button>
                )}
              </div>
            </details>
          ))}
          {report.decisions.map((row) => {
            const invalid = row.changes.at(-1)?.invalid;
            return (
              <details key={row.id}>
                <summary className="cursor-pointer break-words">
                  {row.rule} · {row.target} · {t("maintenance.recorded")} {row.recordedAt} ·{" "}
                  {invalid ? t("maintenance.invalid") : row.verdict} · {row.reason}
                  {row.kind === "logs" && row.values.expected !== undefined && (
                    <span className="block">
                      {t("maintenance.coverage", {
                        covered: row.values.covered,
                        expected: row.values.expected,
                        rejected: row.values.rejected,
                      })}
                      {row.values.firstGap && " · " + t("maintenance.gap", { at: row.values.firstGap })}
                      {row.values.percent &&
                        " · " +
                          t("maintenance.rate", {
                            errors: row.values.errors,
                            requests: row.values.requests,
                            percent: row.values.percent,
                          })}
                    </span>
                  )}
                </summary>
                <pre className="whitespace-pre-wrap break-all">{JSON.stringify(row, null, 2)}</pre>
                <Button
                  disabled={busy}
                  onClick={() => send({ op: invalid ? "restore" : "invalidate", id: row.id })}
                >
                  {invalid ? t("maintenance.restore") : t("maintenance.invalidate")}
                </Button>
              </details>
            );
          })}
          <pre className="overflow-auto whitespace-pre-wrap break-all">
            {JSON.stringify(report.preview, null, 2)}
          </pre>
        </>
      )}
    </div>
  );
}
