import type { EndReason, LastEnd, ServiceDetail } from "@opsifier/contract";
import { Link } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { formatBytes, formatRelativeTime } from "../../lib/format";
import { FormBanner } from "../../ui";
import { sectionsOf, serviceSectionLink } from "./section";

const MINUTE_MS = 60_000;

/** The section where what ended it is put right, on the types of service that have it. */
const PUT_RIGHT: Partial<Record<EndReason, string>> = {
  memory_limit: "resources",
  no_command: "advanced",
};

/** What can keep a container from running at all. Docker then has no exit code to give. */
const HOLD_BACK: ReadonlySet<EndReason> = new Set<EndReason>(["refused", "no_command", "not_executable"]);

/** Why the program of a service ended by itself, and where to put that right. */
export function EndNotice({ detail, end }: { detail: ServiceDetail; end: LastEnd }) {
  const { projectName, name, type, status, replicas } = detail;
  const { namespace, sections } = sectionsOf(type);
  const { t, i18n } = useTranslation(["services", namespace]);
  const isRecent = Date.now() - Date.parse(end.at) < MINUTE_MS;
  // To the minute: this is read aloud each time it changes, and the page asks every few seconds.
  const when = isRecent ? t("ended.justNow") : formatRelativeTime(end.at, i18n.language);
  const isBack = status === "running" && replicas.running >= replicas.desired;
  const neverRan = end.exitCode === null && HOLD_BACK.has(end.reason);
  const title = neverRan ? (isBack ? "started" : "held") : end.again ? "again" : isBack ? "over" : "down";
  // Others go on: it isn't the whole service that ended.
  const whose = replicas.desired > 1 && replicas.running > 0 ? "One" : "";
  const named = end.command === null ? "Unnamed" : "";
  // Only an app has a start command that is somebody's to choose.
  const endsTooSoon = end.reason === "finished" && end.again && type === "app";
  const section = endsTooSoon
    ? "advanced"
    : (PUT_RIGHT[end.reason] ?? (end.shortOfMemory ? "resources" : undefined));
  const reasons: Record<EndReason, string> = {
    memory_limit: t("ended.memoryLimit", { limit: formatBytes(end.memoryLimitBytes) }),
    server_memory: t("ended.serverMemory"),
    unhealthy: t("ended.unhealthy"),
    no_command: t(`ended.noCommand${named}`, { command: end.command }),
    not_executable: t(`ended.notExecutable${named}`, { command: end.command }),
    processor: t("ended.processor"),
    finished: t("ended.finished"),
    refused: end.said === null ? t("ended.refusedUnsaid") : t("ended.refused", { said: end.said }),
    error: end.exitCode === null ? t("ended.errorUnsaid") : t("ended.error", { exitCode: end.exitCode }),
  };
  return (
    <FormBanner tone="warning" title={t(`ended.${title}${whose}`, { service: name, when })} className="mb-3">
      {reasons[end.reason]} {endsTooSoon && `${t("ended.finishedAgain")} `}
      {end.reason === "finished" && !end.again && `${t("ended.finishedOnce")} `}
      {end.shortOfMemory && `${t("ended.shortOfMemory")} `}
      {section !== undefined && sections.includes(section) && (
        <Link
          {...serviceSectionLink(projectName, name, type, section)}
          className="whitespace-nowrap underline underline-offset-2 hover:text-ink"
        >
          {t("ended.open", { section: t(`${namespace}:tabs.${section}`) })}
        </Link>
      )}
    </FormBanner>
  );
}
