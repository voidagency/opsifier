import {
  describeOutsideFinding,
  type OutsideFinding,
  type OutsideSite,
  type OutsideState,
  type OutsideSummary,
} from "@opsifier/contract";
import { useTranslation } from "react-i18next";
import type { Language } from "../../i18n";
import { type VisualState, visualStates } from "../../ui";

/** How a site stands: what its last reading found, unless something goes on with it now or it was never read. */
export type SiteState = OutsideState | "atWork" | "reading" | "never";

export const lamps: Record<SiteState, VisualState> = {
  broken: "failed",
  unmeasured: "unknown",
  atWork: "progress",
  reading: "progress",
  held: "running",
  never: "stopped",
};

export const stateOf = ({
  atWork,
  reading,
  last,
}: Pick<OutsideSite, "atWork" | "reading" | "last">): SiteState =>
  atWork !== null ? "atWork" : reading !== null ? "reading" : (last?.verdict ?? "never");

/** Problems first. A site keeps its place while something goes on with it, rather than move under who asked. */
export function inOrder(sites: readonly OutsideSite[]): OutsideSite[] {
  const rank = ({ last }: OutsideSite) => visualStates.indexOf(lamps[last?.verdict ?? "never"]);
  return [...sites].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}

/** Why a site can't be read for now, nor its program asked for anything. */
export function useBusyReason(): (site: Pick<OutsideSite, "atWork" | "reading">) => string | undefined {
  const { t } = useTranslation("outside-sites");
  return ({ atWork, reading }) =>
    atWork !== null ? t("atWork") : reading !== null ? t("read.already") : undefined;
}

/** How many things are as expected, how many are not, and how many nobody can tell. */
export function useCounts(): (last: OutsideSummary) => string {
  const { t } = useTranslation("outside-sites");
  return ({ held, broken, unmeasured }) => t("counts", { held, broken, count: unmeasured });
}

/** Makes a sentence of what was seen, in the reader's language. */
export function useSentence(): (finding: Pick<OutsideFinding, "seen" | "params">) => string {
  const { i18n } = useTranslation();
  return (finding) => describeOutsideFinding(finding, i18n.language as Language);
}
