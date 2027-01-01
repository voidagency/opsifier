import type { ServiceRef } from "@opsifier/client";
import type { StudioSync } from "@opsifier/contract";
import { useCallback, useEffect, useRef, useState } from "react";
import type { Translate } from "../../i18n/I18nProvider";
import { useServer } from "../../state/ServerContext";

/** While the project's agent server starts, the update is asked for again this often, this many times. */
const AGENT_STARTING_RETRY_MS = 5_000;
const AGENT_STARTING_RETRIES = 8;

/**
 * Opening a project brings its folder up to date with its repository, once per visit, and again whenever
 * someone asks. When the project's agent server, which runs its git, is still starting, the update is
 * asked for again until it can run. A project without an agent server of its own is left to its agent.
 */
export function useProjectSync({ project, service }: ServiceRef, enabled: boolean) {
  const { api } = useServer();
  const [syncing, setSyncing] = useState(false);
  const [result, setResult] = useState<StudioSync | null>(null);
  const [failed, setFailed] = useState(false);
  const retry = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Each visit has its number: an answer for one that is over is not shown on the next.
  const visit = useRef(0);

  const ask = useCallback(
    (force: boolean, retries: number) => {
      const mine = visit.current;
      if (retry.current !== null) {
        clearTimeout(retry.current);
        retry.current = null;
      }
      setSyncing(true);
      api.studio.sync({ project, service }, force).then(
        (answer) => {
          if (visit.current !== mine) {
            return;
          }
          setResult(answer);
          setFailed(false);
          setSyncing(false);
          if (answer.reason === "agent_starting" && retries > 0) {
            retry.current = setTimeout(() => ask(false, retries - 1), AGENT_STARTING_RETRY_MS);
          }
        },
        () => {
          if (visit.current === mine) {
            setFailed(true);
            setSyncing(false);
          }
        },
      );
    },
    [api, project, service],
  );

  useEffect(() => {
    visit.current += 1;
    setResult(null);
    setFailed(false);
    setSyncing(false);
    if (enabled) {
      ask(false, AGENT_STARTING_RETRIES);
    }
    return () => {
      visit.current += 1;
      if (retry.current !== null) {
        clearTimeout(retry.current);
        retry.current = null;
      }
    };
  }, [ask, enabled]);

  const run = useCallback(() => ask(true, AGENT_STARTING_RETRIES), [ask]);
  return { syncing, result, failed, run };
}

/** What bringing the project up to date found, when it is worth saying. */
export function syncNotice(
  sync: { result: StudioSync | null; failed: boolean },
  /** What people call the host of its repository. */
  host: string,
  t: Translate,
): string | null {
  if (sync.failed) {
    return t("studio.sync.failed", { host });
  }
  const { result } = sync;
  switch (result?.state) {
    case undefined:
    case "current":
      return null;
    case "updated": {
      const brought = t("studio.sync.updated", { count: result.pulled, branch: result.branch ?? "", host });
      return result.previewRestarted ? `${brought} ${t("studio.sync.restarting")}` : brought;
    }
    case "blocked":
      return t("studio.sync.blocked", { files: result.blocking.join(", "), host });
    case "diverged":
      return t("studio.sync.diverged", { host });
    case "deferred":
      return t("studio.sync.deferred", { host });
    case "ahead":
      return t("studio.sync.ahead", { count: result.ahead, host });
    case "unavailable":
      // A folder that is no copy of a repository, or a project that waits for its own agent server, has
      // nothing to bring in yet: nothing to say.
      return result.reason === null || result.reason === "not_a_copy" || result.reason === "no_agent"
        ? null
        : t(`studio.sync.reasons.${result.reason}`, { branch: result.branch ?? "", host });
  }
}
