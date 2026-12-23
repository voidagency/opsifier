import {
  type ReviewReport,
  type ReviewRequest,
  reviewReport,
  reviewRequest,
  reviewRow,
} from "@opsifier/contract";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { api } from "../../lib/api";
import { Button } from "../../ui";

export function Review() {
  const { t } = useTranslation("projects");
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<"error" | "done">();
  const [confirmed, setConfirmed] = useState<number>();
  const [result, setResult] = useState<{ request: ReviewRequest; report: ReviewReport }>();
  async function run(index?: number) {
    setBusy(true);
    setStatus(undefined);
    setResult(undefined);
    setConfirmed(undefined);
    try {
      if (index === undefined) {
        const request = reviewRequest.parse(JSON.parse(input));
        const report = await api.post("/maintenance/review", { body: request, schema: reviewReport });
        setResult({ request, report });
      } else {
        const row = result?.report.rows[index];
        if (!row?.proposal || confirmed !== index || result?.request.op !== "targets") throw Error();
        await api.post("/maintenance/link", {
          body: { row: result.request.rows[index], confirm: row.proposal.confirm, expiresAt: row.expiresAt },
          schema: reviewRow,
        });
        setStatus("done");
      }
    } catch {
      setStatus("error");
    } finally {
      setBusy(false);
    }
  }
  return (
    <details className="rounded-md border p-3">
      <summary className="cursor-pointer font-medium">{t("batchReview.title")}</summary>
      <div className="mt-3 grid min-w-0 gap-3">
        <label>
          {t("batchReview.hint")}
          <textarea
            className="mt-2 block w-full rounded border bg-transparent p-2 font-mono text-xs"
            rows={5}
            disabled={busy}
            value={input}
            onChange={(e) => {
              setInput(e.target.value);
              setResult(undefined);
              setStatus(undefined);
              setConfirmed(undefined);
            }}
          />
        </label>
        <Button disabled={!input.trim() || busy} onClick={() => run()}>
          {t(busy ? "batchReview.busy" : "batchReview.run")}
        </Button>
        {status && <p role="status">{t("batchReview." + status)}</p>}
        {result && !result.report.rows.length && <p>{t("batchReview.empty")}</p>}
        {result && <p>{t("batchReview.blocked")}</p>}
        {result?.report.queue && (
          <div className="grid gap-1">
            {(["verify", "waiting", "arbitrate"] as const).map((k) => (
              <p key={k}>
                {t("batchReview." + k)} · {result.report.queue?.[k].length}
              </p>
            ))}
            {result.report.queue.suggestedFamily && (
              <p>
                {t("batchReview.family")} · {result.report.queue.suggestedFamily}
              </p>
            )}
            {result.report.queue.questions.map((q) => (
              <p className="break-words" key={q.role}>
                {t("batchReview.question")} · {q.role} · {q.reasons.join(", ")} · {q.refs.join(", ")}
              </p>
            ))}
          </div>
        )}
        {result?.report.rows.map((row, index) => (
          <article key={row.id} className="grid min-w-0 gap-2 rounded border p-3">
            <strong>
              {row.ref} · {row.project ?? "—"} ·{" "}
              {row.selection ? t("batchReview." + row.selection.group) : (row.delivery?.verdict ?? row.state)}
            </strong>
            <p>
              {row.reason} · {row.role} → {row.nextAction}
            </p>
            {row.selection?.nextAt && <time>{row.selection.nextAt}</time>}
            {row.delivery && (
              <dl className="grid grid-cols-2 gap-1">
                {(
                  ["verdict", "provenance", "configuration", "coverage", "acceptance", "panelReplay"] as const
                ).map((k) => (
                  <div className="contents" key={k}>
                    <dt>{t("batchReview." + k)}</dt>
                    <dd>{row.delivery?.[k]}</dd>
                  </div>
                ))}
              </dl>
            )}
            {row.missing.length > 0 && <p>{row.missing.join(" · ")}</p>}
            <details>
              <summary className="cursor-pointer">JSON</summary>
              <pre className="max-h-64 overflow-auto text-xs">{JSON.stringify(row, null, 2)}</pre>
            </details>
            {row.proposal && (
              <>
                <code>
                  {row.project} / trackerProjects + {row.proposal.addTrackerProject}
                </code>
                <label>
                  <input
                    type="checkbox"
                    checked={confirmed === index}
                    onChange={(e) => setConfirmed(e.target.checked ? index : undefined)}
                  />{" "}
                  {t("batchReview.confirm")}
                </label>
                <Button disabled={busy || confirmed !== index} onClick={() => run(index)}>
                  {t("batchReview.link")}
                </Button>
              </>
            )}
          </article>
        ))}
      </div>
    </details>
  );
}
