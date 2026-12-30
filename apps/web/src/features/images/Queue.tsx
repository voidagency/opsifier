import type { ImageBuild } from "@opsifier/contract";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { formatDuration } from "../../lib/format";
import { Button, Lamp } from "../../ui";
import { useProjectRole } from "../auth/identity";
import { useServerName } from "../nodes/servers";
import { useBuildCalls } from "./calls";
import { BuildNames, BuiltFrom, useNow, useStartedBy, useWaitWords } from "./parts";
import { buildStates } from "./states";

/** How many builds that wait are listed before somebody asks for the others. */
const SHOWN = 6;

function QueueRow({ build, now }: { build: ImageBuild; now: number }) {
  const { t } = useTranslation("images");
  const role = useProjectRole(build.projectName);
  const serverName = useServerName();
  const waits = useWaitWords();
  const startedBy = useStartedBy();
  const { cancel } = useBuildCalls();
  const { projectName, imageName, number, status, server } = build;
  const facts = [
    status === "waiting" ? waits(build) : formatDuration(build.startedAt, null, now),
    server === null ? null : t("queue.on", { server: serverName(server) }),
    startedBy(build),
  ].filter((fact) => fact !== null);
  return (
    <li className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-x-3 border-b py-2.5 last:border-b-0">
      <span className="mt-0.5 inline-flex">
        <Lamp state={buildStates[status]} label={t(`status.${status}`)} still={status === "waiting"} />
      </span>
      <div className="grid grid-cols-1 min-w-0 gap-1">
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5">
          <Link
            to="/images/$project/$image/builds/$number"
            params={{ project: projectName, image: imageName, number: String(number) }}
            className="min-w-0 truncate font-mono text-sm font-medium underline-offset-2 hover:underline"
          >
            {`${projectName}/${imageName} #${number}`}
          </Link>
          <BuiltFrom build={build} />
        </div>
        <BuildNames build={build} most={4} />
        <p className="text-xs text-muted wrap-anywhere">{facts.join(" · ")}</p>
      </div>
      {role !== null && role !== "viewer" && (
        <Button
          size="sm"
          onClick={() => cancel(build)}
          aria-label={t("cancel.named", { image: `${projectName}/${imageName}`, number })}
        >
          {t("cancel.label")}
        </Button>
      )}
    </li>
  );
}

/** What is being built, then what waits, in the order it goes. */
export function Queue({ builds }: { builds: readonly ImageBuild[] }) {
  const { t } = useTranslation("images");
  const [all, setAll] = useState(false);
  const running = builds.filter(({ status }) => status === "running");
  const waiting = builds.filter(({ status }) => status !== "running");
  const now = useNow(running.length > 0);
  if (builds.length === 0) {
    return null;
  }
  const shown = all ? waiting : waiting.slice(0, SHOWN);
  const others = waiting.length - shown.length;
  return (
    <section className="grid grid-cols-1 gap-2" aria-label={t("queue.title")}>
      <h2 className="eyebrow">
        {[
          running.length > 0 && t("queue.running", { count: running.length }),
          waiting.length > 0 && t("queue.waiting", { count: waiting.length }),
        ]
          .filter(Boolean)
          .join(" · ")}
      </h2>
      <ul className="border-y">
        {[...running, ...shown].map((build) => (
          <QueueRow key={`${build.projectName}/${build.imageName}/${build.number}`} build={build} now={now} />
        ))}
      </ul>
      {others > 0 && (
        <div>
          <Button size="sm" variant="ghost" onClick={() => setAll(true)}>
            {t("queue.others", { count: others })}
          </Button>
        </div>
      )}
    </section>
  );
}
