import {
  type OutsideExpectation,
  type OutsideFinding,
  type OutsideHandoverStanding,
  standingOfSigns,
} from "@opsifier/contract";

/** What one look at a site found out, for all that was handed over for it. */
export interface Seen {
  /** What the program on its server says runs. Null when there is none, or it could not be asked. */
  running: string | null;
  /** By what was looked for. */
  findings: ReadonlyMap<string, OutsideFinding>;
}

export interface Given {
  id: string;
  version: string;
  signs: readonly OutsideExpectation[];
  /** Whether it was ever seen there. */
  wasThere: boolean;
}

export interface Standing {
  id: string;
  standing: OutsideHandoverStanding;
  findings: OutsideFinding[];
}

/**
 * Which sign it is. Two versions often have one about the same page, each with words of its own, so the key that
 * tells apart what is expected of a site isn't enough.
 */
export const signId = (sign: OutsideExpectation): string => JSON.stringify(sign);

/**
 * How each stands, given the last handed over first. The order is that in which they were handed over, never that of
 * their numbers: a tag, a date and a commit don't compare. One that came after is taken to hold what came before.
 */
export function standingsOf(given: readonly Given[], { running, findings }: Seen): Standing[] {
  const isKnown = given.some(({ version }) => version === running);
  let isReplaced = false;
  let isClouded = false;
  return given.map(({ id, version, signs, wasThere }) => {
    const found = signs.flatMap((sign) => findings.get(signId(sign)) ?? []);
    let standing: OutsideHandoverStanding;
    if (isReplaced) {
      standing = "passed";
    } else if (running !== null && (isKnown || found.length === 0)) {
      // The program reads it on the server itself, which is worth more than what a page shows.
      standing = version === running ? "installed" : "missing";
    } else {
      standing = standingOfSigns(found);
    }
    if (standing === "missing" && wasThere && isClouded) {
      // It was there, and what came after can't be told: that may well be what took its place.
      standing = "unknown";
    }
    isReplaced ||= standing === "installed";
    isClouded ||= standing === "unknown";
    return { id, standing, findings: found };
  });
}
