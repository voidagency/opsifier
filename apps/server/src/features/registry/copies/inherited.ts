import type { AppDeps } from "../../../core/context";
import type { RegistryRecord } from "../record";
import { knownOf } from "./compare";
import { type Ledger, newLedger, readLedger } from "./ledger";

interface Version {
  tag: string;
  digest: string;
  pushedAt: string | null;
  downloadedAt?: string | null;
}

/** The dates that what a registry has is to go by. */
export interface Dates {
  ofVersion<T extends Version>(image: string, version: T): T;
  /** When something was last pushed to an image, and with no image to the whole registry. */
  ofLastPush(pushedAt: string | null, image?: string): string | null;
}

const AS_THEY_ARE: Dates = {
  ofVersion: (_image, version) => version,
  ofLastPush: (pushedAt) => pushedAt,
};

const later = (one: string | null, other: string | null): string | null =>
  (one ?? "") > (other ?? "") ? one : other;

const ledgers = new WeakMap<AppDeps, Map<string, Ledger>>();

/** What it knew when it took the place: that does not change any more. */
async function ledgerOf(deps: AppDeps, record: RegistryRecord, since: string): Promise<Ledger | null> {
  const known = ledgers.get(deps) ?? new Map<string, Ledger>();
  ledgers.set(deps, known);
  const key = `${record.id}|${since}`;
  const ledger = known.get(key) ?? (await readLedger(deps, record));
  if (ledger !== null) {
    known.set(key, ledger);
  }
  return ledger;
}

/**
 * One that took the place of another dates what it copied from the day of the copy, so that its oldest
 * version would look like its latest. What it had by then goes by what it noted of the other instead, or by
 * when it was sent to this one. A version nothing is known of has no date, and no rule takes it away.
 */
export async function datesIn(deps: AppDeps, record: RegistryRecord): Promise<Dates> {
  const { inheritedAt } = record.spec.registry;
  if (inheritedAt === null) {
    return AS_THEY_ARE;
  }
  const ledger = (await ledgerOf(deps, record, inheritedAt)) ?? newLedger("");
  const { notes, own } = ledger;
  const isSince = (pushedAt: string | null): boolean => pushedAt !== null && pushedAt > inheritedAt;
  const lastIn = (image: string): string | null =>
    [...(notes.get(image)?.values() ?? []), ...(own?.get(image)?.values() ?? [])].reduce<string | null>(
      (last, { sentAt }) => later(last, sentAt),
      null,
    );
  return {
    ofVersion(image, version) {
      if (isSince(version.pushedAt)) {
        return version;
      }
      const known = knownOf(ledger, image, version);
      return {
        ...version,
        pushedAt: known?.sentAt ?? null,
        ...(version.downloadedAt === undefined
          ? {}
          : { downloadedAt: later(version.downloadedAt, known?.downloadedAt ?? null) }),
      };
    },
    ofLastPush: (pushedAt, image) =>
      isSince(pushedAt)
        ? pushedAt
        : image === undefined
          ? [...notes.keys(), ...(own?.keys() ?? [])].map(lastIn).reduce(later, null)
          : lastIn(image),
  };
}
