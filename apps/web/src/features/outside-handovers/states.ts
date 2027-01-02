import {
  describeOutsideHandover,
  type OutsideHandover,
  type OutsideHandoverStanding,
} from "@opsifier/contract";
import { useTranslation } from "react-i18next";
import type { Language } from "../../i18n";
import type { VisualState } from "../../ui";

/** How a version stands: what the last look said of it, unless it was not given yet or never looked for. */
export type Standing = OutsideHandoverStanding | "draft" | "never";

export const standingOf = ({ handedAt, seen }: Pick<OutsideHandover, "handedAt" | "seen">): Standing =>
  handedAt === null ? "draft" : (seen?.standing ?? "never");

const lamps: Record<Standing, VisualState> = {
  draft: "stopped",
  never: "stopped",
  // Somebody has some time to install it: until then, there is nothing wrong.
  missing: "stopped",
  unknown: "unknown",
  installed: "running",
  passed: "stopped",
};

export const lampOf = (one: Pick<OutsideHandover, "handedAt" | "seen" | "late">): VisualState => {
  const standing = standingOf(one);
  return one.late && standing !== "unknown" ? "degraded" : lamps[standing];
};

/** How it stands, in the reader's language. */
export function useStanding(): (one: OutsideHandover) => string {
  const { i18n } = useTranslation();
  return (one) => describeOutsideHandover(one, i18n.language as Language);
}

/** The day something was given, which is all that is known of one given some time ago. */
export const formatDay = (at: string, language: string): string =>
  new Intl.DateTimeFormat(language, { dateStyle: "long" }).format(new Date(at));
