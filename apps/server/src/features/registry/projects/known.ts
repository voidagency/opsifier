import { createHash } from "node:crypto";
import { REGISTRY_TYPE, registryPatternCovers } from "@opsifier/contract";
import { asc, eq } from "drizzle-orm";
import { z } from "zod";
import type { AppDeps } from "../../../core/context";
import type { DbHandle } from "../../../core/db";
import { services } from "../../../core/db/schema";
import type { LinkState } from "../../../core/link/protocol";
import { findProject } from "../../projects/repo";
import { listServiceDomains } from "../../service-tabs/domains/repo";
import { findService } from "../../services/repo";
import { getSetting, putSetting } from "../../system/repo";
import { openSwitchOf } from "../copies/switches";
import { REGISTRY_SERVICES_PASSWORD_CONTEXT, type StoredShare, sharesNow, storedShare } from "../spec";

/**
 * What a server knows of the registries of its panel. Its own are in its database. Of the others it keeps
 * what it was told: a panel by its nodes, and a node by its panel, which only gives it the password of those
 * a project it holds a part of can take images from.
 */
export const REGISTRIES_SETTING = "registries_elsewhere";
const ELSEWHERE_CONTEXT = "registries-elsewhere";

export const registryAddress = z.object({
  host: z.string().regex(/^[a-z0-9][a-z0-9.-]{0,252}$/),
  https: z.boolean(),
});
export type RegistryAddress = z.infer<typeof registryAddress>;

export const knownRegistry = z.object({
  /** Its service's own, which outlives a rename and a move. */
  id: z.string(),
  project: z.string(),
  service: z.string(),
  /** Where it answers, its main address first. */
  addresses: z.array(registryAddress),
  shares: z.array(storedShare),
  /** What the services sign in with. Null when it is not for this server, and while there is no share. */
  password: z.string().nullable(),
  /** On a panel, the node it is on. Null for one of its own server, and in what a node was told. */
  node: z.string().nullable().default(null),
});
export type KnownRegistry = z.infer<typeof knownRegistry>;

type Reading = Pick<AppDeps, "db" | "secrets">;

/**
 * Where a registry answers, its main address first: not one that sends elsewhere, nor one under a path. Those
 * on their way to the copy that takes its place stay its own until that is done. Either of the two lets the
 * services in then, with the same password.
 */
function answeringAt(db: DbHandle, id: string, project: string, service: string): RegistryAddress[] {
  const passing = openSwitchOf(db, id);
  const isLeaving = passing?.from.id === id && (passing.step === "pass" || passing.step === "promote");
  const addresses = isLeaving
    ? passing.addresses
    : listServiceDomains(db, project, service).filter(
        ({ wildcard, path, redirectTo }) => !wildcard && path === "/" && redirectTo === null,
      );
  return [...addresses]
    .sort((one, other) => Number(other.isPrimary) - Number(one.isPrimary))
    .map(({ host, https }) => ({ host, https }));
}

/** The registries of this server. */
export function ownRegistries(deps: Reading): KnownRegistry[] {
  const names = deps.db
    .select({ project: services.projectName, name: services.name })
    .from(services)
    .where(eq(services.type, REGISTRY_TYPE))
    .orderBy(asc(services.projectName), asc(services.name))
    .all();
  return names.flatMap(({ project, name }): KnownRegistry[] => {
    const record = findService(deps.db, project, name);
    const registry = record?.spec.registry ?? null;
    if (record?.id == null || registry === null) {
      return [];
    }
    return [
      {
        id: record.id,
        project,
        service: name,
        addresses: answeringAt(deps.db, record.id, project, name),
        shares: sharesNow(registry),
        password:
          registry.services === null
            ? null
            : deps.secrets.unseal(registry.services.sealedPassword, REGISTRY_SERVICES_PASSWORD_CONTEXT),
        node: null,
      },
    ];
  });
}

/** Those of the other servers, as this one was last told of them. */
export function registriesElsewhere(deps: Reading): KnownRegistry[] {
  const sealed = getSetting(deps.db, REGISTRIES_SETTING);
  if (typeof sealed !== "string") {
    return [];
  }
  const read = z.array(knownRegistry).safeParse(JSON.parse(deps.secrets.unseal(sealed, ELSEWHERE_CONTEXT)));
  return read.success ? read.data : [];
}

/** Keeps what was told, and says whether that is something new. */
export function keepElsewhere(
  deps: Reading,
  db: DbHandle,
  told: readonly KnownRegistry[],
  now: Date,
): boolean {
  const next = JSON.stringify(told);
  if (next === JSON.stringify(registriesElsewhere({ ...deps, db: db as Reading["db"] }))) {
    return false;
  }
  putSetting(db, REGISTRIES_SETTING, deps.secrets.seal(next, ELSEWHERE_CONTEXT), now);
  return true;
}

/** Those of this server first: nothing another one says takes their place. */
export const knownRegistries = (deps: Reading): KnownRegistry[] => [
  ...ownRegistries(deps),
  ...registriesElsewhere(deps),
];

/** Tells one password from another without giving it away: it is too long to be found from this. */
export const printOf = (password: string): string => createHash("sha256").update(password).digest("hex");

const LEFT_SETTING = "registry_passwords_left";

/** The prints of those a server left the panel with, until each has been replaced. */
export function passwordsLeft(db: DbHandle): string[] {
  const read = z.array(z.string()).safeParse(getSetting(db, LEFT_SETTING));
  return read.success ? read.data : [];
}

export const keepPasswordsLeft = (db: DbHandle, prints: Iterable<string>, now: Date): void =>
  putSetting(db, LEFT_SETTING, [...new Set(prints)], now);

/** What the services of this server sign in with, for a log to leave out. */
export const servicesPasswords = (deps: Reading): string[] =>
  knownRegistries(deps).flatMap(({ password }) => (password === null ? [] : [password]));

/** Where Docker can take an image from it. It never sends a password to an address without HTTPS. */
export const hostsOf = ({ addresses }: Pick<KnownRegistry, "addresses">): string[] =>
  addresses.filter(({ https }) => https).map(({ host }) => host);

/** Whether a share is for the project that has this name now, and not for one that had it before. */
export function isFor(
  { project, since }: StoredShare,
  now: { name: string; createdAt: Date } | undefined,
): boolean {
  return (
    now !== undefined &&
    (project === null || (project === now.name && now.createdAt.getTime() <= Date.parse(since)))
  );
}

/** What the shares of a registry open to a project of this server. */
export function openTo(db: DbHandle, { shares }: Pick<KnownRegistry, "shares">, project: string): string[] {
  const row = findProject(db, project);
  return [...new Set(shares.filter((share) => isFor(share, row)).flatMap(({ images }) => images))];
}

export const covers = (patterns: readonly string[], image: string): boolean =>
  patterns.some((pattern) => registryPatternCovers(pattern, image));

/**
 * What a node is told of the registries of the other servers. It hears where they all are, to say why an image
 * is refused, and gets the password of those that are open to one of its projects.
 */
export function registriesFor(
  deps: Reading,
  nodeId: string,
  projects: ReadonlyArray<{ name: string; createdAt: Date }>,
): LinkState["registries"] {
  return knownRegistries(deps)
    .filter(({ node }) => node !== nodeId)
    .map(({ id, project, service, addresses, shares, password }) => {
      const theirs = shares.filter((share) => projects.some((one) => isFor(share, one)));
      return {
        id,
        project,
        service,
        addresses,
        shares: theirs,
        password: theirs.length === 0 ? null : password,
      };
    })
    .sort((one, other) => one.id.localeCompare(other.id));
}
