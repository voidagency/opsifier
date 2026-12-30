import {
  MAX_REGISTRY_SHARES,
  registryImageName,
  registryImagePattern,
  registrySettingsState,
  registryTag,
} from "@opsifier/contract";
import { z } from "zod";
import type { AppDeps } from "../../../core/context";
import { conflict } from "../../../core/errors";
import { LINK_PREFIX } from "../../../core/link/protocol";
import { applyRegistrySettings } from "../apply";
import { listTags } from "../client";
import { changeRegistry, type Operation } from "../copies/operations";
import { readerOf } from "../reader";
import { askingAs, findRegistry, refuseCopy, targetOf } from "../record";
import type { StoredShare } from "../spec";
import { RegistryUnreachableError } from "../transport";
import { listNeeds } from "../users";
import { openedTo, servicesAccount } from "./account";
import { covers, knownRegistry, ownRegistries, printOf } from "./known";
import { addressOf, hostOf } from "./right";

/** What the panel has the server of a registry do for its projects, one path for each operation. */
export const PROJECTS_PATH = `${LINK_PREFIX}/registry-projects`;

/** Somebody waits for a list, and is told that a registry says nothing rather than wait longer. */
const PROMPT = { seconds: 10 };
const about = z.object({ id: z.string().min(1).max(64) });
const count = z.number().int().min(0);

/** A registry as its own server describes it. */
export const toldRegistry = knownRegistry.extend({
  /** The registry it is a copy of. Nobody takes anything from it then. */
  copyOf: z.object({ project: z.string(), service: z.string() }).nullable(),
});
export type ToldRegistry = z.infer<typeof toldRegistry>;

/** An image of one of the registries asked about, and the service that takes it. */
export const imageUse = z.object({
  project: z.string(),
  service: z.string(),
  host: z.string(),
  image: z.string(),
  /** Somebody gave this service a password for it: no share has anything to do with it. */
  own: z.boolean(),
});
export type ImageUse = z.infer<typeof imageUse>;

/** Why a registry has no list to give. */
const heard = z.enum(["answering", "stopped", "silent"]);

const operation = <I, O>(
  one: Omit<Operation<I, O>, "maxBytes"> & { maxBytes?: number },
): Operation<I, O> => ({ maxBytes: 4 * 1024 * 1024, ...one });

export function describeRegistries(deps: AppDeps): ToldRegistry[] {
  return ownRegistries(deps).map((registry) => {
    const copyOf = findRegistry(deps, registry.id)?.spec.registry.copyOf ?? null;
    return {
      ...registry,
      copyOf: copyOf === null ? null : { project: copyOf.projectName, service: copyOf.serviceName },
    };
  });
}

const described = (deps: AppDeps, id: string): ToldRegistry | null =>
  describeRegistries(deps).find((registry) => registry.id === id) ?? null;

/** A registry is open to so many projects, one by one, and no more. */
export function assertRoom(shares: readonly unknown[]): void {
  if (shares.length > MAX_REGISTRY_SHARES) {
    throw conflict(
      "too_many_registry_shares",
      "This registry is open to as many projects, one by one, as it can be.",
    );
  }
}

const byProject = (one: StoredShare, other: StoredShare): number =>
  (one.project ?? "").localeCompare(other.project ?? "", "en");

/** Gives a registry other shares. Without any, the account goes with the last of them. */
async function changeShares(
  deps: AppDeps,
  id: string,
  change: (shares: readonly StoredShare[]) => StoredShare[],
): Promise<z.infer<typeof changedAnswer>> {
  const record = findRegistry(deps, id);
  if (record === undefined) {
    return { registry: null, settings: "stopped" };
  }
  refuseCopy(deps, record);
  const drawn = await servicesAccount(deps);
  changeRegistry(deps, id, (registry) => {
    const shares = change(registry.shares).sort(byProject);
    assertRoom(shares);
    return { ...registry, ...openedTo(shares, registry.services ?? drawn) };
  });
  const settings = await applyRegistrySettings(deps, targetOf(record));
  return { registry: described(deps, id), settings };
}

const changedAnswer = z.object({ registry: toldRegistry.nullable(), settings: registrySettingsState });

/** Reads from a registry, or says why there is nothing to read. */
async function hear<T>(
  deps: AppDeps,
  id: string,
  read: (record: NonNullable<ReturnType<typeof findRegistry>>) => Promise<T>,
): Promise<{ state: z.infer<typeof heard>; read: T | null }> {
  const record = findRegistry(deps, id);
  if (record === undefined) {
    return { state: "silent", read: null };
  }
  if (record.spec.stopped) {
    return { state: "stopped", read: null };
  }
  try {
    return { state: "answering", read: await read(record) };
  } catch (error) {
    if (error instanceof RegistryUnreachableError) {
      deps.logger.info({ err: error, registry: id }, "A registry did not say what it has");
      return { state: "silent", read: null };
    }
    throw error;
  }
}

export const OPERATIONS = {
  /** The registries of a server, with what its own services and those of the others sign in with. */
  tell: operation({
    input: z.object({}),
    output: z.object({ registries: z.array(toldRegistry) }),
    timeoutMs: 15_000,
    run: (deps) => ({ registries: describeRegistries(deps) }),
  }),

  /**
   * Opens a registry to a project, or to all of them, and closes it without an image. `since` is by the clock
   * of the panel, which dates the projects too.
   */
  share: operation({
    input: about.extend({
      project: z.string().nullable(),
      images: z.array(registryImagePattern),
      since: z.iso.datetime(),
    }),
    output: changedAnswer,
    timeoutMs: 45_000,
    run: (deps, { id, project, images, since }) =>
      changeShares(deps, id, (shares) => {
        const others = shares.filter((share) => share.project !== project);
        return images.length === 0 ? others : [...others, { project, images, since }];
      }),
  }),

  /** Takes back what was open to projects that are gone. */
  drop: operation({
    input: about.extend({ shares: z.array(z.object({ project: z.string(), since: z.iso.datetime() })) }),
    output: changedAnswer,
    timeoutMs: 45_000,
    run: (deps, { id, shares: gone }) =>
      changeShares(deps, id, (shares) =>
        shares.filter(
          ({ project, since }) => !gone.some((one) => one.project === project && one.since === since),
        ),
      ),
  }),

  /** Draws the services another password, when theirs is still the one a server left the panel with. */
  renew: operation({
    input: about.extend({ spent: z.string() }),
    output: changedAnswer,
    timeoutMs: 45_000,
    async run(deps, { id, spent }) {
      const record = findRegistry(deps, id);
      if (record === undefined) {
        return { registry: null, settings: "stopped" };
      }
      // While a copy takes the place, both have the one there is: it is replaced once it is known who stays.
      refuseCopy(deps, record);
      const drawn = await servicesAccount(deps);
      const { password = null } = ownRegistries(deps).find((registry) => registry.id === id) ?? {};
      if (password !== null && printOf(password) === spent) {
        changeRegistry(deps, id, (registry) => ({ ...registry, services: drawn }));
      }
      const settings = await applyRegistrySettings(deps, targetOf(record));
      return { registry: described(deps, id), settings };
    },
  }),

  images: operation({
    input: about.extend({ patterns: z.array(registryImagePattern) }),
    output: z.object({
      state: heard,
      images: z.array(
        z.object({
          name: registryImageName,
          newestTag: z.string().nullable(),
          pushedAt: z.iso.datetime().nullable(),
        }),
      ),
      partial: z.boolean(),
    }),
    timeoutMs: 20_000,
    async run(deps, { id, patterns }) {
      const { state, read } = await hear(deps, id, (record) => readerOf(deps).listOf(record, PROMPT));
      const images = (read?.images ?? []).filter(({ name }) => covers(patterns, name));
      return {
        state,
        images: images.map(({ name, newestTag, pushedAt }) => ({ name, newestTag, pushedAt })),
        partial: read !== null && read.total > read.images.length,
      };
    },
  }),

  tags: operation({
    input: about.extend({ image: registryImageName }),
    output: z.object({ state: heard, tags: z.array(registryTag), total: count }),
    timeoutMs: 20_000,
    async run(deps, { id, image }) {
      const { state, read } = await hear(deps, id, (record) =>
        listTags(askingAs(deps, record), image, PROMPT),
      );
      return { state, tags: read?.tags ?? [], total: read?.total ?? 0 };
    },
  }),

  /** The services of a server that take their image at one of these addresses. */
  uses: operation({
    input: z.object({ hosts: z.array(z.string()) }),
    output: z.object({ uses: z.array(imageUse) }),
    timeoutMs: 20_000,
    async run(deps, { hosts }) {
      const wanted = new Set(hosts);
      const uses = (await listNeeds(deps)).flatMap(({ record, needs }) => {
        const { source } = record.spec;
        const own = source?.type === "image" && source.username !== null;
        return needs.flatMap(({ image: reference, kept }): ImageUse[] => {
          const at = kept ? null : addressOf(reference);
          const host = hostOf(at?.address ?? "");
          return at === null || !wanted.has(host)
            ? []
            : [{ project: record.projectName, service: record.name, host, image: at.image, own }];
        });
      });
      const seen = new Map(uses.map((use) => [Object.values(use).join(" "), use]));
      return { uses: [...seen.values()] };
    },
  }),
};

export type OperationName = keyof typeof OPERATIONS;
type InputOfOperation<T> = T extends Operation<infer I, infer _> ? I : never;
type OutputOfOperation<T> = T extends Operation<infer _, infer O> ? O : never;
export type InputOf<N extends OperationName> = InputOfOperation<(typeof OPERATIONS)[N]>;
export type OutputOf<N extends OperationName> = OutputOfOperation<(typeof OPERATIONS)[N]>;
