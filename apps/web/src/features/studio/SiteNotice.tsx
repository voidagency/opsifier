import { type StudioAppDetail, type StudioRefresh, siteTrouble } from "@opsifier/contract";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { CircleAlert, X } from "lucide-react";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { errorMessage } from "../../lib/forms";
import { studioApi, studioAppQuery } from "./api";

/** Why a site could not show its project's files as they are now: what its command printed, or a refusal. */
export type RefreshFailure = StudioRefresh | string;

/**
 * Has the site a project shows look at the project's files again, one request at a time, then `onDone`
 * loads its page. What went wrong stays until it is put away, or until a later one goes well.
 */
export function useSiteRefresh(app: StudioAppDetail, onDone: () => void) {
  const { t } = useTranslation(["studio", "common"]);
  const queryClient = useQueryClient();
  const [refreshing, setRefreshing] = useState(false);
  const [failure, setFailure] = useState<RefreshFailure | null>(null);
  const asking = useRef(false);

  const run = async () => {
    if (asking.current) {
      return;
    }
    asking.current = true;
    setRefreshing(true);
    try {
      const answer = await studioApi.refreshSite(app.project, app.service);
      setFailure(answer.ok ? null : answer);
      onDone();
    } catch (reason) {
      setFailure(errorMessage(reason, t));
      // It may be that the site stopped, or is gone: the page says which once it is read again.
      void queryClient.invalidateQueries({ queryKey: studioAppQuery(app.project, app.service).queryKey });
    } finally {
      asking.current = false;
      setRefreshing(false);
    }
  };
  return { run, refreshing, failure, dismiss: () => setFailure(null) };
}

/** What keeps the site a project shows from showing its files as they are. */
export function SiteNotice({
  app,
  failure,
  onDismiss,
}: {
  app: StudioAppDetail;
  failure: RefreshFailure | null;
  onDismiss: () => void;
}) {
  const { t } = useTranslation("studio");
  const { site } = app;
  const trouble = siteTrouble(app);
  if (site !== null && trouble !== null) {
    const name = `${site.project}/${site.service}`;
    return (
      <div role="status" className="flex items-start gap-2 border-b bg-wash px-3 py-1.5 text-xs">
        <CircleAlert aria-hidden="true" className="mt-px size-3.5 shrink-0 text-muted" />
        <p className="min-w-0 flex-1 wrap-anywhere">{t(`site.${trouble}`, { name })}</p>
        {trouble !== "gone" && (
          <Link
            to="/projects/$project/services/$service"
            params={{ project: site.project, service: site.service }}
            className="shrink-0 font-medium text-accent hover:underline"
          >
            {t("site.open")}
          </Link>
        )}
      </div>
    );
  }
  if (failure === null) {
    return null;
  }
  return (
    <div role="alert" className="flex items-start gap-2 border-b border-bad/40 bg-bad/5 px-3 py-1.5 text-xs">
      <CircleAlert aria-hidden="true" className="mt-px size-3.5 shrink-0 text-bad" />
      <div className="grid min-w-0 flex-1 gap-1">
        {typeof failure === "string" ? (
          <p className="wrap-anywhere">{failure}</p>
        ) : (
          <>
            <p>
              {failure.code === null ? t("site.tooLong") : t("site.commandFailed", { code: failure.code })}
            </p>
            {failure.output.trim() !== "" && (
              <pre className="max-h-32 overflow-auto whitespace-pre-wrap wrap-anywhere font-mono text-muted">
                {failure.output.trim()}
              </pre>
            )}
          </>
        )}
      </div>
      <button
        type="button"
        aria-label={t("site.dismiss")}
        onClick={onDismiss}
        className="shrink-0 rounded-sm text-muted hover:text-ink"
      >
        <X aria-hidden="true" className="size-3.5" />
      </button>
    </div>
  );
}
