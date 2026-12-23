import { Resolver } from "node:dns/promises";
import { isIP } from "node:net";

/** The addresses a name leads to. Null when nobody could say: that is not the same as none. */
export type Resolve = (host: string) => Promise<string[] | null>;

const resolver = new Resolver({ timeout: 2000, tries: 2 });
const NO_ADDRESS = new Set(["ENOTFOUND", "ENODATA"]);

const answerOf = (asked: Promise<string[]>): Promise<string[] | null> =>
  asked.catch((error: NodeJS.ErrnoException) => (NO_ADDRESS.has(error.code ?? "") ? [] : null));

export const resolveHost: Resolve = async (host) => {
  if (isIP(host) !== 0) {
    return [host];
  }
  const answers = await Promise.all([answerOf(resolver.resolve4(host)), answerOf(resolver.resolve6(host))]);
  const found = answers.flatMap((addresses) => addresses ?? []);
  return found.length === 0 && answers.includes(null) ? null : found;
};
