import type { AskRegistry } from "../client";
import { askInTurn, distinct, fileOf, isThere, keyOfNamed, type Named, readCited } from "../manifests";
import type { AskOptions } from "../transport";

/** What is not there of all that a version names, by digest. */
export interface Lacked {
  /** Images of a list, or lists in it. The registry can be asked to get each of them. */
  manifests: string[];
  /** Settings and layers, which come only with the image they are of. */
  files: string[];
}

export const isWhole = ({ manifests, files }: Lacked): boolean => manifests.length + files.length === 0;

/**
 * What a registry lacks of some versions, each by its digest. It says that it has a version once it has its
 * manifest, and for a list of images that is the list alone: so all that it names is looked for, down to the
 * layers. Nothing is fetched for that, and nothing is counted as a download.
 */
export async function lackedBy(
  ask: AskRegistry,
  versions: readonly Named[],
  options?: AskOptions,
): Promise<Lacked[]> {
  const read = await readCited(ask, versions, options);
  const files = distinct(
    [...read.values()].flatMap(({ image, cited }) =>
      [...(cited?.files.keys() ?? [])].map((digest) => ({ image, digest })),
    ),
  );
  const answers = await askInTurn(
    ask,
    files.map((one) => fileOf(one, "HEAD")),
    options,
  );
  const absent = new Set(
    files.flatMap((one, index) => {
      const answer = answers[index];
      return answer !== undefined && isThere(answer) ? [] : [keyOfNamed(one)];
    }),
  );
  const lookFor = ({ image, digest }: Named, lacked: Lacked, seen: Set<string>): Lacked => {
    if (seen.has(digest)) {
      return lacked;
    }
    seen.add(digest);
    const cited = read.get(keyOfNamed({ image, digest }))?.cited ?? null;
    if (cited === null) {
      lacked.manifests.push(digest);
      return lacked;
    }
    lacked.files.push(
      ...[...cited.files.keys()].filter((file) => absent.has(keyOfNamed({ image, digest: file }))),
    );
    for (const one of cited.manifests) {
      lookFor({ image, digest: one }, lacked, seen);
    }
    return lacked;
  };
  return versions.map((version) => lookFor(version, { manifests: [], files: [] }, new Set()));
}
