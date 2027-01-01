import { endReason, type LastEnd, type ServiceDetail } from "@opsifier/contract";
import type { Translate } from "../../i18n/I18nProvider";
import type { Language } from "../../i18n/translate";
import { formatBytes, formatRelative } from "../../lib/format";

/** What can keep a container from running at all. Docker then has no exit code to give. */
const HOLD_BACK: ReadonlySet<string> = new Set(["refused", "no_command", "not_executable"]);

type Service = Pick<ServiceDetail, "status" | "replicas">;

function howItEnded({ reason, again, exitCode }: LastEnd, { status, replicas }: Service) {
  const isBack = status === "running" && replicas.running >= replicas.desired;
  const neverRan = exitCode === null && HOLD_BACK.has(reason);
  return neverRan ? (isBack ? "started" : "held") : again ? "again" : isBack ? "over" : "down";
}

/** Whether it now runs as it should, however it ended. */
export const isOver = (end: LastEnd, service: Service): boolean =>
  ["started", "over"].includes(howItEnded(end, service));

/** How a service's program last ended, or what keeps it from starting, and why, in a sentence or two. */
export function endedText(t: Translate, language: Language, end: LastEnd, service: Service): string {
  const { reason, at, memoryLimitBytes, shortOfMemory, command, said } = end;
  const { replicas } = service;
  // Others go on: it isn't the whole service that ended.
  const whose = replicas.desired > 1 && replicas.running > 0 ? "service.ended.part" : "service.ended";
  const why = (): string => {
    if (reason === "memory_limit") {
      return t("service.ended.memory_limit", { limit: formatBytes(memoryLimitBytes, language) ?? "" });
    }
    if (command !== null && (reason === "no_command" || reason === "not_executable")) {
      return t(`service.ended.named.${reason}`, { command });
    }
    if (reason === "refused" && said !== null) {
      return t("service.ended.named.refused", { said });
    }
    // A panel newer than this app can know of reasons that it doesn't.
    return t(`service.ended.${endReason.safeParse(reason).success ? reason : "error"}`);
  };
  const how = t(`${whose}.${howItEnded(end, service)}`, { when: formatRelative(at, language) });
  return [how, why(), ...(shortOfMemory ? [t("service.ended.short_of_memory")] : [])].join(" ");
}
