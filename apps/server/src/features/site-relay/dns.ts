import { Resolver } from "node:dns/promises";
import { isIP } from "node:net";

/** The addresses a name leads to, as far as DNS said. */
export interface Answer {
  addresses: string[];
  /** False when only one of the two kinds of address was answered for: the other is unknown, not absent. */
  complete: boolean;
}

/** Null when nobody could say: that is not the same as no address. */
export type Resolve = (host: string) => Promise<Answer | null>;

const resolver = new Resolver({ timeout: 2000, tries: 2 });
const NO_ADDRESS = new Set(["ENOTFOUND", "ENODATA"]);

const answerOf = (asked: Promise<string[]>): Promise<string[] | null> =>
  asked.catch((error: NodeJS.ErrnoException) => (NO_ADDRESS.has(error.code ?? "") ? [] : null));

export const resolveHost: Resolve = (host) => answerFrom(resolver, host);

/** Asks one resolver in particular. */
export async function answerFrom(
  asked: Pick<Resolver, "resolve4" | "resolve6">,
  host: string,
): Promise<Answer | null> {
  if (isIP(host) !== 0) {
    return { addresses: [host], complete: true };
  }
  const answers = await Promise.all([answerOf(asked.resolve4(host)), answerOf(asked.resolve6(host))]);
  const addresses = answers.flatMap((found) => found ?? []);
  const complete = !answers.includes(null);
  return addresses.length === 0 && !complete ? null : { addresses, complete };
}
