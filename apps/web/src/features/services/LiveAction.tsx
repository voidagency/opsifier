import { type ActionEntry, actionsTopic } from "@opsifier/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { errorMessage } from "../../lib/forms";
import { useTopic } from "../../lib/realtime";
import { Button, Lamp, toast } from "../../ui";
import { ActionLog } from "../activity/ActionLog";
import { ActionLogDialog } from "../activity/ActionLogDialog";
import { actionDetailQuery, actionsApi } from "../activity/api";
import { actionPhase } from "../activity/labels";
import { serviceKey, serviceQuery } from "./api";

/** Ends kept for an Action whose name hasn't been read yet, because it was over before the answer came. */
const KEPT_ENDS = 20;

const isOpen = (status: ActionEntry["status"]) => status === "queued" || status === "running";

/** An Action of a service that is waiting or running, as the tab it belongs to shows it. */
export interface LiveAction {
  id: string;
  type: string;
  status: ActionEntry["status"];
  phase: string | null;
}

export interface LiveActionOptions {
  project: string;
  service: string;
  /** The Action types the tab is about. Any other work on the service is none of its business. */
  types: readonly string[];
  /**
   * Runs once for each Action that ends, however it ended: what the tab shows has to be read again.
   * When it returns a promise, whoever waits for the Action waits for that as well.
   */
  onEnd: () => unknown;
}

/**
 * The Action of one of these types that is waiting or running on a service, wherever it was started.
 * Realtime events say when it moves on; the Action itself is read again every few seconds in case one
 * was missed. `run` asks for one and waits for its end, which is in the Action it answers with.
 */
export function useLiveAction({ project, service, types, onEnd }: LiveActionOptions): {
  live: LiveAction | null;
  run: (request: () => Promise<ActionEntry>) => Promise<ActionEntry>;
} {
  const queryClient = useQueryClient();
  const { data: detail } = useQuery(serviceQuery(project, service));
  const [started, setStarted] = useState<ActionEntry | null>(null);
  const [ended, setEnded] = useState<ReadonlySet<string>>(() => new Set());
  const onEndRef = useRef(onEnd);
  const waiting = useRef(new Map<string, (action: ActionEntry) => void>());
  const ends = useRef(new Map<string, Promise<ActionEntry>>());
  useEffect(() => {
    onEndRef.current = onEnd;
  }, [onEnd]);

  const finish = useCallback(
    (action: ActionEntry) => {
      setEnded((current) => (current.has(action.id) ? current : new Set(current).add(action.id)));
      const told = Promise.resolve(onEndRef.current()).then(
        () => action,
        () => action,
      );
      void queryClient.invalidateQueries({ queryKey: serviceKey(project, service), exact: true });
      const tell = waiting.current.get(action.id);
      if (tell !== undefined) {
        waiting.current.delete(action.id);
        void told.then(tell);
        return;
      }
      ends.current.set(action.id, told);
      const [oldest] = ends.current.keys();
      if (ends.current.size > KEPT_ENDS && oldest !== undefined) {
        ends.current.delete(oldest);
      }
    },
    [queryClient, project, service],
  );

  const run = useCallback(async (request: () => Promise<ActionEntry>) => {
    const action = await request();
    const end = ends.current.get(action.id);
    if (end !== undefined) {
      ends.current.delete(action.id);
      return end;
    }
    // An event may already have told more about it than this answer does.
    setStarted((current) => (current?.id === action.id ? current : action));
    return new Promise<ActionEntry>((resolve) => waiting.current.set(action.id, resolve));
  }, []);

  useTopic<ActionEntry>(actionsTopic, (action) => {
    if (!types.includes(action.type) || action.projectName !== project || action.serviceName !== service) {
      return;
    }
    if (isOpen(action.status)) {
      setStarted(action);
    } else {
      finish(action);
    }
  });

  const running = detail?.activeAction ?? null;
  const active = running !== null && types.includes(running.type) ? running : null;
  const current =
    started !== null && !ended.has(started.id)
      ? started
      : active !== null && !ended.has(active.id)
        ? active
        : null;
  const liveId = current?.id ?? null;

  const { data: action } = useQuery({
    ...actionDetailQuery(liveId ?? ""),
    enabled: liveId !== null,
    refetchInterval: 3000,
  });
  const read = action !== undefined && action.id === liveId ? action : null;
  const readEnd = read !== null && !isOpen(read.status) ? read : null;

  useEffect(() => {
    if (readEnd !== null) {
      finish(readEnd);
    }
  }, [readEnd, finish]);

  const fromEvent = started?.id === liveId ? started : null;
  return {
    live:
      current === null || readEnd !== null
        ? null
        : {
            id: current.id,
            type: current.type,
            status: fromEvent?.status ?? read?.status ?? "running",
            phase: fromEvent?.phase ?? read?.phase ?? null,
          },
    run,
  };
}

/** Opens the output of an Action of the service in a dialog, which the tab has to put on the page. */
export function useActionLog(): { openLog: (actionId: string) => Promise<void>; logDialog: ReactNode } {
  const { t } = useTranslation(["services", "common"]);
  const queryClient = useQueryClient();
  const [action, setAction] = useState<ActionEntry | null>(null);
  const openLog = useCallback(
    async (actionId: string) => {
      try {
        setAction(await queryClient.fetchQuery(actionDetailQuery(actionId)));
      } catch (failure) {
        toast.error(t("liveAction.logFailed"), errorMessage(failure, t));
      }
    },
    [queryClient, t],
  );
  return { openLog, logDialog: <ActionLogDialog action={action} onClose={() => setAction(null)} /> };
}

/**
 * The work going on now: what it is, its step, and its output as it is written. With words for it, a
 * button stops that work, for what leaves nothing half done.
 */
export function LiveActionPanel({
  live,
  title,
  stopLabel,
}: {
  live: LiveAction;
  title: string;
  stopLabel?: string;
}) {
  const { t } = useTranslation(["activity", "services", "common"]);
  const phase = actionPhase(live, t);
  // Stays until the panel goes away with the Action: what is asked to stop may take a moment.
  const [stopping, setStopping] = useState<string | null>(null);
  const stop = async () => {
    setStopping(live.id);
    try {
      await actionsApi.cancel(live.id);
    } catch (failure) {
      setStopping(null);
      toast.error(errorMessage(failure, t));
    }
  };
  return (
    <section aria-label={title} className="grid gap-3 rounded-sm border p-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Lamp state="progress" decorative />
        <h3 className="font-medium">{title}</h3>
        {live.status === "queued" ? (
          <span className="text-sm text-muted">{t("services:liveAction.queued")}</span>
        ) : (
          phase !== null && <span className="text-sm text-muted">{phase}</span>
        )}
        {stopLabel !== undefined && (
          <Button size="sm" className="ml-auto" pending={stopping === live.id} onClick={stop}>
            {stopLabel}
          </Button>
        )}
      </div>
      <div className="h-56 rounded-sm border bg-raised">
        <ActionLog key={live.id} actionId={live.id} />
      </div>
    </section>
  );
}
