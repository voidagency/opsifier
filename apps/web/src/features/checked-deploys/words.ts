import type { CheckedDeploy } from "@opsifier/contract";
import type { TFunction } from "i18next";

/** Why it ended as it did, then what runs now, in the interface's language. */
export function checkedSummary(deploy: CheckedDeploy, t: TFunction): string {
  const { status, reason, pages, previousRelease, databases } = deploy;
  if (status === "running") {
    return "";
  }
  const say = (key: string, values: Record<string, unknown> = {}) =>
    t(`service-checked-deploys:${key}`, values);
  if (status === "kept") {
    return say("outcome.kept", { count: pages.compared });
  }
  const why = reason === null ? [] : [say(`reason.${reason}`, { count: pages.worse, total: pages.compared })];
  const withData = status === "reverted" && databases.some(({ restored }) => restored);
  // It was on its way back when the panel stopped, which is not the same as nobody having looked at it.
  const halfWay = status === "interrupted" && reason !== null;
  const now = withData ? "revertedWithData" : halfWay ? "halfWay" : status;
  return [...why, say(`outcome.${now}`, { number: previousRelease })].join(" ");
}

/** The databases that would go back if it were undone now. */
export const databasesToPutBack = ({ databases }: Pick<CheckedDeploy, "databases">): string[] =>
  databases.filter(({ backupId, restored }) => backupId !== null && !restored).map(({ service }) => service);
