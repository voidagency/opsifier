import { join } from "node:path";
import type { z } from "zod";
import type { AppDeps } from "../../../core/context";
import { conflict, notFound } from "../../../core/errors";
import { readFolderDisk } from "../../server/disk";
import { listDomainRows } from "../../service-tabs/domains/service";
import { saveServiceSpec } from "../../services/repo";
import { applyRegistrySettings } from "../apply";
import { listImages, listTags } from "../client";
import { Memo } from "../memo";
import { openedTo, servicesAccount } from "../projects/account";
import { readerOf } from "../reader";
import {
  askingAs,
  findRegistry,
  listRegistries,
  type RegistryRecord,
  requireRegistry,
  targetOf,
} from "../record";
import { createRegistry, newCopyOf } from "../service";
import { type StoredAddress, type StoredRegistry, storedCleanup } from "../spec";
import { RegistryUnreachableError } from "../transport";
import { assignAddresses, toAddress } from "./addresses";
import { copierOf } from "./copier";
import { listingsOf } from "./listing";
import {
  accountsRequest,
  agreeAnswer,
  agreeRequest,
  appliedAnswer,
  assignRequest,
  createCopyAnswer,
  createCopyRequest,
  demoteRequest,
  followAnswer,
  followRequest,
  holdRequest,
  listAnswer,
  listRequest,
  MAX_LISTING_BYTES,
  MAX_TOLD_BYTES,
  nothing,
  promoteRequest,
  type Sample,
  type Survey,
  type SurveyedRegistry,
  serveAnswer,
  serveRequest,
  settleAnswer,
  settleRequest,
  survey,
  surveyRequest,
  type ToldListing,
} from "./wire";

/** A page that shows how a registry is doing says that it does not answer rather than wait longer. */
const PROMPT = { seconds: 5 };
/** Measuring a disk takes a container of its own. */
const ROOM_KEPT_MS = 60_000;
/** How long one answer waits for a copy to have everything. Whoever waits asks again. */
const SETTLED_WITHIN_MS = 20_000;
/** The first images to look at for one that has a version. */
const SAMPLED = 5;

/** Something the panel has the server of a registry do, on its own server or on a node. */
export interface Operation<I, O> {
  input: z.ZodType<I>;
  output: z.ZodType<O>;
  timeoutMs: number;
  /** The longest answer there can be. */
  maxBytes: number;
  run(deps: AppDeps, input: I): Promise<O> | O;
}

const operation = <I, O>(
  one: Omit<Operation<I, O>, "maxBytes"> & { maxBytes?: number },
): Operation<I, O> => ({ maxBytes: 64 * 1024, ...one });

/** Changes the definition of a registry, as it is saved now. */
export function changeRegistry(
  deps: Pick<AppDeps, "db" | "now">,
  id: string,
  change: (registry: StoredRegistry) => StoredRegistry,
): RegistryRecord | null {
  const record = findRegistry(deps, id);
  if (record === undefined) {
    return null;
  }
  const { projectName, name, spec } = record;
  const registry = change(spec.registry);
  if (JSON.stringify(registry) !== JSON.stringify(spec.registry)) {
    saveServiceSpec(deps.db, projectName, name, { ...spec, registry }, new Date(deps.now()));
  }
  return { ...record, spec: { ...spec, registry } };
}

export const addressesOf = (deps: Pick<AppDeps, "db">, record: RegistryRecord): StoredAddress[] =>
  listDomainRows(deps.db, targetOf(record)).map(toAddress);

/** Saves a change, and waits a little for the registry to go by it. */
async function put(
  deps: AppDeps,
  id: string,
  change: (registry: StoredRegistry) => StoredRegistry,
): Promise<{ record: RegistryRecord; applied: boolean }> {
  const record = changeRegistry(deps, id, change);
  if (record === null) {
    throw notFound("This registry is not on this server any more.");
  }
  return { record, applied: (await applyRegistrySettings(deps, targetOf(record))) === "applied" };
}

const heldFor = (deps: Pick<AppDeps, "now">, seconds: number): string | null =>
  seconds === 0 ? null : new Date(deps.now() + seconds * 1000).toISOString();

/** What it was is not what it is now: nothing that was read of it counts any more. */
function forget(deps: AppDeps, record: RegistryRecord): void {
  if (record.id !== null) {
    copierOf(deps).forget(record.id);
  }
  readerOf(deps).forget(targetOf(record));
}

async function isAnswering(deps: AppDeps, record: RegistryRecord): Promise<boolean> {
  if (record.spec.stopped) {
    return false;
  }
  try {
    const [answer] = await askingAs(deps, record)([{ method: "GET", path: "/v2/" }], PROMPT);
    return answer?.status === 200;
  } catch (error) {
    if (error instanceof RegistryUnreachableError) {
      return false;
    }
    throw error;
  }
}

async function describe(deps: AppDeps, record: RegistryRecord, rooms: boolean): Promise<SurveyedRegistry[]> {
  const { id, projectName, name, spec } = record;
  if (id === null) {
    return [];
  }
  const { copyOf, copies } = spec.registry;
  const [answering, disk] = await Promise.all([
    isAnswering(deps, record),
    rooms ? readerOf(deps).diskOf(record) : null,
  ]);
  return [
    {
      id,
      project: projectName,
      service: name,
      answering,
      usedBytes: disk?.usedBytes ?? null,
      addresses: addressesOf(deps, record),
      copies,
      copyOf:
        copyOf === null
          ? null
          : {
              id: copyOf.id,
              project: copyOf.projectName,
              service: copyOf.serviceName,
              passwordHash: copyOf.passwordHash,
              serving: copyOf.serving !== null,
              progress: copierOf(deps).progressOf(id),
              isBehind: copierOf(deps).isBehind(id),
            },
    },
  ];
}

const freeRooms = new WeakMap<AppDeps, Memo<number | null>>();

/** What is left on the disk where new services go. */
function freeRoomOf(deps: AppDeps): Promise<number | null> {
  const known = freeRooms.get(deps) ?? new Memo<number | null>(ROOM_KEPT_MS, deps.now);
  freeRooms.set(deps, known);
  const folder = join(deps.config.dataDir, "projects");
  return known.get(folder, async () => (await readFolderDisk(deps, folder))?.freeBytes ?? null);
}

/** The last version to be sent, to look for on an address. */
async function sampleOf(deps: AppDeps, record: RegistryRecord): Promise<Sample | null> {
  const ask = askingAs(deps, record);
  const { images } = await listImages(ask);
  for (const { name: image } of images.slice(0, SAMPLED)) {
    const [latest] = (await listTags(ask, image)).tags;
    if (latest !== undefined) {
      return { image, tag: latest.tag, digest: latest.digest };
    }
  }
  return null;
}

async function surveyHere(deps: AppDeps, rooms: boolean): Promise<Survey> {
  const [registries, freeBytes] = await Promise.all([
    Promise.all(listRegistries(deps).map((record) => describe(deps, record, rooms))),
    rooms ? freeRoomOf(deps) : null,
  ]);
  return { registries: registries.flat(), freeBytes };
}

async function listHere(
  deps: AppDeps,
  record: RegistryRecord,
  { known, fresh }: { known: string | null; fresh: boolean },
): Promise<{ listing: ToldListing | null; hasTooMany: boolean }> {
  if (fresh && record.id !== null) {
    listingsOf(deps).forget(record.id);
  }
  try {
    const { mark, images, bytes } = await listingsOf(deps).read(record);
    const hasTooMany = bytes > MAX_LISTING_BYTES;
    return { listing: hasTooMany ? null : { mark, images: mark === known ? null : images }, hasTooMany };
  } catch (error) {
    if (error instanceof RegistryUnreachableError) {
      return { listing: null, hasTooMany: false };
    }
    throw error;
  }
}

/** Everything a panel asks the server of a registry, for the sake of its copies. */
export const OPERATIONS = {
  survey: operation({
    input: surveyRequest,
    output: survey,
    timeoutMs: 30_000,
    maxBytes: 4 * 1024 * 1024,
    run: (deps, { rooms }) => surveyHere(deps, rooms),
  }),

  /** What an original has. Null when it is not on this server any more. */
  list: operation({
    input: listRequest,
    output: listAnswer.nullable(),
    timeoutMs: 3 * 60_000,
    maxBytes: MAX_TOLD_BYTES,
    async run(deps, { id, ...about }) {
      const record = findRegistry(deps, id);
      if (record === undefined) {
        return null;
      }
      const { accesses, cleanup, shares } = record.spec.registry;
      return {
        ...(await listHere(deps, record, about)),
        standby: { accesses, cleanup, addresses: addressesOf(deps, record), shares },
      };
    },
  }),

  /** Lets in the copies of a registry, and those only. */
  accounts: operation({
    input: accountsRequest,
    output: nothing,
    timeoutMs: 30_000,
    async run(deps, { id, copies }) {
      const record = changeRegistry(deps, id, (registry) => ({ ...registry, copies }));
      if (record !== null) {
        await applyRegistrySettings(deps, targetOf(record));
      }
      return {};
    },
  }),

  /** Brings a copy in line with what its original has. It goes on with that after this has answered. */
  follow: operation({
    input: followRequest,
    output: followAnswer,
    timeoutMs: 60_000,
    run: (deps, request) => ({ needsListing: !copierOf(deps).follow(request.id, request) }),
  }),

  /** Resolves once a copy has found out what it lacks, or a little later at most. */
  soon: operation({
    input: listRequest.pick({ id: true }),
    output: nothing,
    timeoutMs: 30_000,
    async run(deps, { id }) {
      await copierOf(deps).soon(id);
      return {};
    },
  }),

  create: operation({
    input: createCopyRequest,
    output: createCopyAnswer,
    timeoutMs: 60_000,
    async run(deps, { project, service, original, actorEmail }) {
      await createRegistry(deps, project, { name: service }, actorEmail ?? undefined, {
        id: original.id,
        projectName: original.project,
        serviceName: original.service,
      });
      return { id: requireRegistry(deps, { projectName: project, serviceName: service }).id ?? "" };
    },
  }),

  /** Shuts out whoever pushes to a registry for a while, or lets them in again. What it has can be pulled. */
  hold: operation({
    input: holdRequest,
    output: appliedAnswer,
    timeoutMs: 30_000,
    async run(deps, { id, seconds }) {
      const { applied } = await put(deps, id, (registry) => ({
        ...registry,
        heldUntil: heldFor(deps, seconds),
      }));
      return { applied };
    },
  }),

  settle: operation({
    input: settleRequest,
    output: settleAnswer,
    timeoutMs: SETTLED_WITHIN_MS + 30_000,
    async run(deps, { id, mark, thorough }) {
      const copier = copierOf(deps);
      const ms = Math.min(SETTLED_WITHIN_MS, deps.rollout.timeoutMs);
      const settled = await copier.settle(id, mark, ms, thorough);
      return { ...settled, progress: copier.progressOf(id) };
    },
  }),

  /** Has a copy give what it has to whoever its original lets in. It takes nothing yet, from anybody. */
  serve: operation({
    input: serveRequest,
    output: serveAnswer,
    timeoutMs: 60_000,
    async run(deps, { id, tryHash, services }) {
      const account = await servicesAccount(deps, services ?? undefined);
      const { record, applied } = await put(deps, id, (registry) => {
        const { copyOf } = registry;
        if (copyOf === null || copyOf.standby === null) {
          throw conflict("registry_copy_behind", "It never heard whom its original lets in.");
        }
        // Its services come in with the password they have, and nothing changes for them.
        const { services: opened } = openedTo(copyOf.standby.shares, account);
        return { ...registry, services: opened, copyOf: { ...copyOf, serving: { tryHash } } };
      });
      forget(deps, record);
      return {
        applied,
        addresses: record.spec.registry.copyOf?.standby?.addresses ?? [],
        sample: applied ? await sampleOf(deps, record) : null,
      };
    },
  }),

  /** Has registries of one server answer on these addresses, and on no others. */
  assign: operation({
    input: assignRequest,
    output: nothing,
    timeoutMs: 60_000,
    async run(deps, { registries }) {
      await assignAddresses(deps, registries);
      return {};
    },
  }),

  /**
   * Makes a copy the original, open to whom the one was whose place it takes, and with its rules. It takes
   * nothing yet: when the panel never hears that this was done, the other one gets its place back.
   */
  promote: operation({
    input: promoteRequest,
    output: appliedAnswer,
    timeoutMs: 60_000,
    async run(deps, { id, seconds }) {
      const { record, applied } = await put(deps, id, (registry) => {
        const { copyOf } = registry;
        const { accesses, cleanup, shares } = copyOf?.standby ?? registry;
        const inheritedAt = new Date(deps.now()).toISOString();
        const opened = openedTo(shares, registry.services);
        const heldUntil = heldFor(deps, seconds);
        return copyOf === null
          ? registry
          : { ...registry, ...opened, accesses, cleanup, copyOf: null, inheritedAt, heldUntil };
      });
      forget(deps, record);
      return { applied };
    },
  }),

  /**
   * Makes a registry the copy of another, whatever it was. It keeps its images: what only it has is shown,
   * and stays. One that was that copy already keeps what it knows of its original.
   */
  demote: operation({
    input: demoteRequest,
    output: appliedAnswer,
    timeoutMs: 60_000,
    async run(deps, { id, original }) {
      const about = { id: original.id, projectName: original.project, serviceName: original.service };
      const before = findRegistry(deps, id)?.spec.registry.copyOf ?? null;
      const copyOf =
        before?.id === original.id
          ? { ...before, ...about, serving: null }
          : { ...(await newCopyOf(deps, about)), hadPlace: before?.hadPlace ?? true };
      // Before anything that takes a while: they lead to the other one, and are shown as this one's until then.
      await assignAddresses(deps, [{ id, addresses: [] }]);
      const { record, applied } = await put(deps, id, (registry) => ({
        ...registry,
        ...openedTo([], null),
        accesses: [],
        cleanup: storedCleanup.parse({}),
        copies: [],
        copyOf,
        heldUntil: null,
        inheritedAt: null,
      }));
      forget(deps, record);
      return { applied };
    },
  }),

  agree: operation({
    input: agreeRequest,
    output: agreeAnswer,
    timeoutMs: 30_000,
    run: (deps, { id, versions }) => ({ agreed: copierOf(deps).agree(id, versions) }),
  }),
};

export type OperationName = keyof typeof OPERATIONS;
type InputOfOperation<T> = T extends Operation<infer I, infer _> ? I : never;
type OutputOfOperation<T> = T extends Operation<infer _, infer O> ? O : never;
export type InputOf<N extends OperationName> = InputOfOperation<(typeof OPERATIONS)[N]>;
export type OutputOf<N extends OperationName> = OutputOfOperation<(typeof OPERATIONS)[N]>;
