import { describeOutsideHandover, type OutsideHandoverTable } from "@opsifier/contract";
import type { SummaryPart } from "../notifications/service";

/** How many lines of each kind the message has. The page has them all. */
const LINES = 15;

type One = OutsideHandoverTable["handovers"][number];

const day = (at: string | null): string =>
  at === null
    ? "?"
    : new Intl.DateTimeFormat("en-GB", { dateStyle: "long", timeZone: "UTC" }).format(new Date(at));

function lines(ones: readonly One[]): string {
  const said = ones
    .slice(0, LINES)
    .map(
      (one) =>
        `- ${one.site.name}: ${describeOutsideHandover(one, "en")} Handed over on ${day(one.handedAt)}.`,
    );
  const more = ones.length - said.length;
  return [...said, ...(more > 0 ? [`- and ${more} more`] : [])].join("\n");
}

/**
 * What one look at all the sites has to say, in one message: what somebody was given long enough ago to have installed
 * it, and didn't. One that nothing tells from the version before is for the page to say: it would come back each month.
 */
export function monthlyPart(handovers: readonly One[]): SummaryPart | null {
  const late = handovers.filter((one) => one.late);
  const missing = late.filter(({ seen }) => seen?.standing === "missing");
  const unknown = late.filter(({ seen, signs }) => seen?.standing === "unknown" && signs.length > 0);
  if (missing.length === 0 && unknown.length === 0) {
    return null;
  }
  const versions = (amount: number) => `${amount} ${amount === 1 ? "version is" : "versions are"}`;
  return {
    name: "outsideSite",
    headline: [
      ...(missing.length === 0 ? [] : [`${versions(missing.length)} not online`]),
      ...(unknown.length === 0 ? [] : [`${unknown.length} can't be told`]),
    ].join(", "),
    body: [
      ...(missing.length === 0 ? [] : [`Handed over, and not online:\n${lines(missing)}`]),
      ...(unknown.length === 0 ? [] : [`Nobody can tell, as when a site is down:\n${lines(unknown)}`]),
    ].join("\n\n"),
  };
}
