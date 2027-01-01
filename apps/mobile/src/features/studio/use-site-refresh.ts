import type { ServiceRef } from "@opsifier/client";
import { type StudioApp, type StudioRefresh, siteTrouble } from "@opsifier/contract";
import { useCallback, useEffect, useRef, useState } from "react";
import { type Translate, useI18n } from "../../i18n/I18nProvider";
import { useServer } from "../../state/ServerContext";
import { describeError } from "../../ui/describe-error";

/** What a site's command prints is for a wide screen: here, its last words are enough. */
const MAX_OUTPUT = 400;

/** What a refresh that did not go well has to say. Null when there is nothing to. */
export function refreshTrouble({ ok, code, output }: StudioRefresh, t: Translate): string | null {
  if (ok) {
    return null;
  }
  const said = output.trim().slice(-MAX_OUTPUT);
  const what = code === null ? t("studio.site.tooLong") : t("studio.site.commandFailed", { code });
  return said === "" ? what : `${what}\n${said}`;
}

/** What keeps the site a project shows from showing it at all. */
export function siteNotice(app: Pick<StudioApp, "site" | "siteStatus">, t: Translate): string | null {
  const trouble = siteTrouble(app);
  return trouble === null || app.site === null
    ? null
    : t(`studio.site.${trouble}`, { name: `${app.site.project}/${app.site.service}` });
}

/**
 * Has the site a project shows look at the project's files again, one request at a time, then `onDone`
 * loads its page. `answers` counts the times the agent finished working: each is followed by one.
 */
export function useSiteRefresh(
  { project, service }: ServiceRef,
  enabled: boolean,
  answers: number,
  onDone: () => void,
) {
  const { api } = useServer();
  const { t } = useI18n();
  const [refreshing, setRefreshing] = useState(false);
  const [trouble, setTrouble] = useState<string | null>(null);
  const asking = useRef(false);
  const done = useRef(onDone);
  done.current = onDone;

  const run = useCallback(() => {
    if (asking.current) {
      return;
    }
    asking.current = true;
    setRefreshing(true);
    api.studio
      .refreshSite({ project, service })
      .then(
        (answer) => {
          setTrouble(refreshTrouble(answer, t));
          done.current();
        },
        (error: unknown) => setTrouble(describeError(error, t)),
      )
      .finally(() => {
        asking.current = false;
        setRefreshing(false);
      });
  }, [api, project, service, t]);

  const seen = useRef(answers);
  useEffect(() => {
    if (seen.current !== answers) {
      seen.current = answers;
      if (enabled) {
        run();
      }
    }
  }, [answers, enabled, run]);

  return { run, refreshing, trouble, dismiss: useCallback(() => setTrouble(null), []) };
}
