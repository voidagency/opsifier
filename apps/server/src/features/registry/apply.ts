import { mkdir, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { RegistrySettingsState } from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import { conflict } from "../../core/errors";
import { writeFileAtomic } from "../../core/proxy";
import { qualifiedName } from "../services/compile";
import {
  CONFIG_FILE,
  compileRegistrySettings,
  copyUser,
  PASSWORDS_FILE,
  REGISTRY_SERVICES_USER,
  type RegistrySettings,
  type RegistrySource,
  registrySettingsDir,
  SOURCE_FILE,
  TRY_USER,
} from "../services/compile/registry";
import { findService } from "../services/repo";
import { type ServiceTarget, serviceDir } from "../services/service";
import { goesBySettings } from "./client";
import { findImages } from "./images-folder";
import { askingAs, isRegistryRecord, listRegistries, type RegistryRecord, targetOf } from "./record";
import { hasEnded, isHeldAt, REGISTRY_COPY_PASSWORD_CONTEXT, sharesNow } from "./spec";
import { type AskOptions, RegistryUnreachableError } from "./transport";

const FILE_MODE = 0o600;
const FOLDER_MODE = 0o700;
/** A registry reads a changed file within a second or two. Past this somebody is not kept waiting for it. */
const APPLY_MS = 8_000;

const registryAt = (deps: Pick<AppDeps, "db">, target: ServiceTarget): RegistryRecord | null => {
  const record = findService(deps.db, target.projectName, target.serviceName);
  return record !== undefined && isRegistryRecord(record) ? record : null;
};

/** Where a copy takes its images from. Null for any other registry, and for a copy that takes none now. */
export function sourceOf(
  deps: Pick<AppDeps, "secrets">,
  { id, spec: { registry } }: RegistryRecord,
): RegistrySource | null {
  const { copyOf } = registry;
  if (id === null || copyOf === null || copyOf.url === null || copyOf.serving !== null) {
    return null;
  }
  return {
    url: copyOf.url,
    user: copyUser(id),
    password: deps.secrets.unseal(copyOf.sealedPassword, REGISTRY_COPY_PASSWORD_CONTEXT),
    passwordHash: copyOf.passwordHash,
  };
}

/** The same images with nothing said twice: hundreds of projects can be open to what one of them covers. */
export function widest(patterns: readonly string[]): string[] {
  const all = [...new Set(patterns)];
  const starts = all.filter((pattern) => pattern.endsWith("*")).map((pattern) => pattern.slice(0, -1));
  return all.filter(
    (pattern) => !starts.some((start) => `${start}*` !== pattern && pattern.startsWith(start)),
  );
}

/**
 * What a registry has to go by at this moment. An access whose end has passed is not in it any more, and
 * nobody pushes while a copy is taking its place. A copy lets nobody in until it is the one that does.
 */
export function settingsOf(deps: Pick<AppDeps, "now" | "secrets">, record: RegistryRecord): RegistrySettings {
  const now = deps.now();
  const { registry } = record.spec;
  const { copyOf, copies } = registry;
  const trying = copyOf?.serving ?? null;
  // Nothing is taken in that would be lost if the other one stays in its place after all.
  const isHeld = trying !== null || isHeldAt(registry, now);
  const people = trying === null ? registry.accesses : (copyOf?.standby?.accesses ?? []);
  const shared = widest(sharesNow(registry).flatMap(({ images }) => images));
  const everything = { images: ["*"], level: "pull" as const };
  return compileRegistrySettings({
    panelPasswordHash: registry.panelPasswordHash,
    accesses: [
      ...people
        .filter((access) => !hasEnded(access, now))
        .map((access) => (isHeld ? { ...access, level: "pull" as const } : access)),
      ...copies.map(({ id, passwordHash }) => ({ ...everything, name: copyUser(id), passwordHash })),
      ...(registry.services === null || shared.length === 0
        ? []
        : [
            {
              images: shared,
              level: "pull" as const,
              name: REGISTRY_SERVICES_USER,
              passwordHash: registry.services.passwordHash,
            },
          ]),
      ...(trying === null ? [] : [{ ...everything, name: TRY_USER, passwordHash: trying.tryHash }]),
    ],
    source: sourceOf(deps, record),
  });
}

/** Makes a folder in one that is there. False when that one is not. */
async function makeIn(folder: string): Promise<boolean> {
  try {
    await mkdir(folder, { mode: FOLDER_MODE });
    return true;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "EEXIST" || code === "ENOENT") {
      return code === "EEXIST";
    }
    throw error;
  }
}

/** Puts another file in its place, unless it says the same. Answers what was there. */
async function replaceFile(path: string, contents: string): Promise<string | null> {
  const before = await readFile(path, "utf8").catch(() => null);
  if (before !== contents) {
    await writeFileAtomic(path, contents, FILE_MODE);
  }
  return before;
}

const namesIn = (passwords: string | null): string[] =>
  (passwords ?? "").split("\n").flatMap((line) => (line === "" ? [] : [line.slice(0, line.indexOf(":"))]));

interface Written {
  record: RegistryRecord;
  settings: RegistrySettings;
  /** The accounts the files before had, and these no longer do. */
  shutOut: string[];
}

/** By database, the last write asked for of each registry. Two at once would leave the older of the two. */
const writes = new WeakMap<AppDeps["db"], Map<string, Promise<unknown>>>();

function inTurn<T>(db: AppDeps["db"], key: string, work: () => Promise<T>): Promise<T> {
  const lines = writes.get(db) ?? new Map<string, Promise<unknown>>();
  writes.set(db, lines);
  const mine = (lines.get(key) ?? Promise.resolve()).catch(() => undefined).then(work);
  lines.set(key, mine);
  const leave = () => {
    if (lines.get(key) === mine) {
      lines.delete(key);
    }
  };
  mine.then(leave, leave);
  return mine;
}

/**
 * Writes what a registry goes by, as it is saved when its turn comes. Null when there is nowhere to write:
 * it is no longer there, or its folder is not, as while it is being renamed. Making that folder here would
 * be in the way of the one that is on its way.
 */
export function writeRegistrySettings(
  deps: Pick<AppDeps, "db" | "config" | "now" | "secrets">,
  target: ServiceTarget,
): Promise<Written | null> {
  return inTurn(deps.db, `${target.projectName}/${target.serviceName}`, async () => {
    const record = registryAt(deps, target);
    if (record === null) {
      return null;
    }
    const settings = settingsOf(deps, record);
    const folder = registrySettingsDir(deps.config.dataDir, target.projectName, target.serviceName);
    if (!(await makeIn(dirname(folder))) || !(await makeIn(folder))) {
      return null;
    }
    // Who gets in, before what they may do: one that is taken out is out at once, and a password that was
    // replaced never has the rights that came with the new one.
    const before = await replaceFile(join(folder, PASSWORDS_FILE), settings.passwords);
    // What a copy signs in with is there before the settings that name it, and gone after they no longer do.
    const source = join(folder, SOURCE_FILE);
    if (settings.source !== null) {
      await replaceFile(source, settings.source);
    }
    await replaceFile(join(folder, CONFIG_FILE), settings.config);
    if (settings.source === null) {
      await rm(source, { force: true });
    }
    const left = new Set(namesIn(settings.passwords));
    return { record, settings, shutOut: namesIn(before).filter((name) => !left.has(name)) };
  });
}

/**
 * What has to be on the disk before a registry starts: the files it goes by, and the folder its images were
 * in. Without that one, what would be sent to an empty registry would end up on the server's own disk.
 */
export async function prepareRegistry(deps: AppDeps, target: ServiceTarget): Promise<void> {
  const record = registryAt(deps, target);
  if (record === null) {
    return;
  }
  const images = await findImages(deps, record);
  if (images?.disk === "missing") {
    throw conflict(
      "registry_images_missing",
      `The folder of this registry's images is not there: ${images.path}. If they are on a disk of their own, mount it, then restart the panel, which only sees the disks that were there when it started. To start again with no image, make that folder.`,
    );
  }
  await mkdir(serviceDir(deps, target.projectName, target.serviceName), {
    recursive: true,
    mode: FOLDER_MODE,
  });
  await writeRegistrySettings(deps, target);
}

/** Whether something of it is meant to run. */
async function isUp(
  deps: Pick<AppDeps, "docker">,
  { projectName, name, spec }: RegistryRecord,
): Promise<boolean> {
  if (spec.stopped) {
    return false;
  }
  const swarm = await deps.docker.inspectService(qualifiedName(projectName, name));
  return (swarm?.spec.Mode?.Replicated?.Replicas ?? 0) > 0;
}

/** Whether it goes by these settings now, asked once. */
export async function settingsInForce(
  deps: Pick<AppDeps, "docker" | "secrets">,
  record: RegistryRecord,
  { check }: RegistrySettings,
  options?: AskOptions,
): Promise<boolean> {
  return goesBySettings(askingAs(deps, record, check.user), check.image, options);
}

/**
 * Gives a registry what is saved, without starting it again, and waits a little for it to say that it goes
 * by it. What could not be written now is written by the next pass.
 */
export async function applyRegistrySettings(
  deps: AppDeps,
  target: ServiceTarget,
): Promise<RegistrySettingsState> {
  try {
    const written = await writeRegistrySettings(deps, target);
    if (written === null || !(await isUp(deps, written.record))) {
      return "stopped";
    }
    const deadline = performance.now() + Math.min(APPLY_MS, deps.rollout.timeoutMs);
    while (!(await settingsInForce(deps, written.record, written.settings))) {
      if (performance.now() >= deadline) {
        return "pending";
      }
      await sleep(deps.rollout.pollMs);
    }
    return "applied";
  } catch (error) {
    if (!(error instanceof RegistryUnreachableError)) {
      deps.logger.warn({ err: error, target }, "Could not give a registry its settings");
    }
    return "pending";
  }
}

/**
 * Goes through the registries of this server: closes the accesses whose end has come, and puts right the
 * files of any that a write missed.
 */
export async function sweepRegistries(deps: AppDeps): Promise<void> {
  for (const registry of listRegistries(deps)) {
    const target = targetOf(registry);
    try {
      const written = await writeRegistrySettings(deps, target);
      const ended = new Set(
        written?.record.spec.registry.accesses
          .filter((access) => hasEnded(access, deps.now()))
          .map(({ name }) => name),
      );
      for (const name of written?.shutOut.filter((account) => ended.has(account)) ?? []) {
        deps.actions.record({
          type: "registry.access-ended",
          title: `The access ${name} of ${target.projectName}/${target.serviceName} has ended`,
          ...target,
        });
      }
    } catch (error) {
      deps.logger.warn({ err: error, target }, "Could not write the settings of a registry");
    }
  }
}
