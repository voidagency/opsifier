import { setTimeout as sleep } from "node:timers/promises";
import type { ActionEntry, ApiError, DuplicateProjectRequest, ProjectSummary } from "@opsifier/contract";
import { and, desc, eq, isNotNull } from "drizzle-orm";
import { runAs } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import { actions } from "../../core/db/schema";
import { AppError } from "../../core/errors";
import { isNetworked } from "../private-network/repo";
import { isNameTaken, MAX_NAMES_TRIED, nameForCopy } from "../project-duplicate/names";
import { askForTrial, type TriableThere } from "../project-duplicate/service";
import { saveExpiry } from "../project-expiry/repo";
import { sweepNow } from "../project-expiry/service";
import { findProject, type ProjectRow } from "../projects/repo";
import { changeRow, type RowRecord } from "./repo";
import { isWithoutRoom, patienceFor } from "./room";
import { follow, noteDeployed, timing as polling, Undone, type Work } from "./work";

const HOUR_MS = 60 * 60_000;
/** A copy goes at this time by itself, should nobody be there to remove it before. */
const COPY_LASTS_MS = 12 * HOUR_MS;
/** How long the copy of a project that failed is kept, when the recipe says to. */
export const KEPT_FOR_MS = 24 * HOUR_MS;

export const timing = {
  /** How long the removal of a copy is waited for before the next project gets its turn all the same. */
  removalMs: 10 * 60_000,
};

const after = (deps: AppDeps, ms: number): Date => new Date(deps.now() + ms);

/** What tells the copy of a row apart from any other project. */
type Copied = Pick<RowRecord, "copyName" | "copySince" | "copyUntil">;

/** The copy a series made for a row, if it is still there. A project made since under its name is somebody's. */
function copyOf(deps: AppDeps, { copyName, copySince }: Copied): ProjectRow | undefined {
  const project = copyName === null ? undefined : findProject(deps.db, copyName);
  return project !== undefined && project.createdAt.getTime() === copySince?.getTime() ? project : undefined;
}

/** Whether a copy still goes when the series said. One that somebody gave another date, or none, is theirs. */
const isOurs = ({ expiresAt }: ProjectRow, { copyUntil }: Copied): boolean =>
  expiresAt !== null && expiresAt.getTime() === copyUntil?.getTime();

/** Gives the copy of a row another time to go. */
function letGo(deps: AppDeps, row: RowRecord, project: ProjectRow, expiresAt: Date): ProjectRow {
  saveExpiry(deps.db, project.name, { expiresAt, deleteVolumes: true }, after(deps, 0));
  changeRow(deps.db, row, { copyUntil: expiresAt });
  return { ...project, expiresAt };
}

/** What is started in a copy: the services that a recipe names itself, and those that run when it leaves that open. */
export interface Started {
  named: readonly string[];
  running: boolean;
}

/**
 * Refuses a project whose copy, once started, would work in something that is not its own, or would not be what the
 * project is. Nothing of what is tried may be felt elsewhere, and what it says has to be true of the project.
 */
async function assertStaysApart(
  deps: AppDeps,
  { signal }: Work,
  project: string,
  { named, running }: Started,
): Promise<void> {
  let told: TriableThere[];
  try {
    told = await askForTrial(deps, project, signal);
  } catch (error) {
    signal.throwIfAborted();
    throw error instanceof AppError ? new Undone(error.message) : error;
  }
  const started = told.filter(({ name, runs }) => named.includes(name) || (running && runs));
  const wrong = started.flatMap(({ name, touches, lacks }) => {
    // What a step starts by its name can be filled by the next one.
    const why = touches ?? (named.includes(name) ? null : lacks);
    return why === null ? [] : [`${name} can't be tried on a copy: ${why}.`];
  });
  const servers = [...new Set(started.map(({ server }) => server))];
  if (servers.length > 1 && isNetworked(deps.db, project)) {
    wrong.push(
      `The services to start are on ${servers.join(" and ")}, which a private network joins, and a closed copy has none.`,
    );
  }
  if (wrong.length > 0) {
    throw new Undone(wrong.join(" "));
  }
}

/**
 * Copies a project for the series, in networks that lead nowhere, and gives its name. The row knows of it from the
 * moment it is there, which `onMade` hears of: whatever happens next, somebody can tell that it is to go.
 */
export async function makeCopy(
  deps: AppDeps,
  work: Work,
  row: RowRecord,
  { name: source, services }: ProjectSummary,
  started: Started,
  onMade: () => void,
): Promise<string> {
  const waitFor = patienceFor(work);
  const tried = new Set<string>();
  const names = services.map(({ name }) => name);
  for (;;) {
    const name = nameForCopy(deps.db, { source, word: "try", services: names }, tried);
    tried.add(name);
    const request = {
      name,
      data: "copy",
      deploy: started.running,
      expiry: { expiresAt: after(deps, COPY_LASTS_MS).toISOString(), deleteVolumes: true },
      closedNetwork: true,
      onlyWithRoom: true,
    } satisfies DuplicateProjectRequest;
    // Again each time: a while can pass until there is room, and somebody have given it a folder meanwhile.
    await assertStaysApart(deps, work, source, started);
    work.signal.throwIfAborted();
    const { status, answer } = await work.call(
      "POST",
      `/api/v1/projects/${source}/duplicate`,
      request,
      work.signal,
    );
    if (status < 400) {
      const made = findProject(deps.db, name);
      changeRow(deps.db, row, {
        copyName: name,
        copySince: made?.createdAt ?? null,
        copyUntil: made?.expiresAt ?? null,
      });
      onMade();
      work.log(`Copying ${source} to ${name}`);
      await follow(work, answer as ActionEntry);
      for (const service of started.running ? names : []) {
        noteDeployed(work, name, service);
      }
      return name;
    }
    const refusal = (answer as Partial<ApiError> | null)?.error;
    if (refusal !== undefined && isWithoutRoom(refusal)) {
      await waitFor(refusal);
      tried.delete(name);
      continue;
    }
    if (!isNameTaken(refusal?.code) || tried.size >= MAX_NAMES_TRIED) {
      throw new Undone(refusal?.message ?? `The copy was refused with the error ${status}.`);
    }
  }
}

/** Has the copy of a row stay for a day, for whoever wants to see what is wrong there. */
export function keepCopy(deps: AppDeps, row: RowRecord): boolean {
  const project = copyOf(deps, row);
  if (project === undefined || !isOurs(project, row)) {
    return false;
  }
  letGo(deps, row, project, after(deps, KEPT_FOR_MS));
  return true;
}

/**
 * Has the copy of a row go, with all it holds, from now on: the panel sees to it every minute, whatever happens to the
 * series. One that somebody gave another date, or none, stays until then.
 */
export function sendAway(deps: AppDeps, row: RowRecord): ProjectRow | undefined {
  const project = copyOf(deps, row);
  if (project === undefined || !isOurs(project, row)) {
    return undefined;
  }
  return project.expiresAt !== null && project.expiresAt.getTime() > deps.now()
    ? letGo(deps, row, project, after(deps, 0))
    : project;
}

/** What was last over in a project, on whichever server it was. */
const lastEnded = (deps: AppDeps, projectName: string) =>
  deps.db
    .select({ id: actions.id, status: actions.status })
    .from(actions)
    .where(and(eq(actions.projectName, projectName), isNotNull(actions.finishedAt)))
    .orderBy(desc(actions.finishedAt), desc(actions.seq))
    .limit(1)
    .get();

/**
 * Removes the copy of a row, and waits until nothing is left of it: the next one takes the room it had. Says what is in
 * the way when it doesn't go.
 */
export async function removeCopy(deps: AppDeps, work: Work, row: RowRecord): Promise<string | null> {
  const project = sendAway(deps, row);
  if (project === undefined) {
    return null;
  }
  work.log(`Removing ${project.name}`);
  let seen: string | undefined;
  for (let waited = 0; ; waited += polling.pollMs) {
    // Each step is asked for as soon as the one before is over. After one that failed, the next minute does.
    const last = lastEnded(deps, project.name);
    if (waited === 0 || (last !== undefined && last.id !== seen && last.status !== "failed")) {
      // It goes through every project past its date, and whoever asked for the series has no part in the others.
      await runAs({ origin: "system" }, () => sweepNow(deps));
    }
    seen = last?.id;
    const left = copyOf(deps, row);
    // Gone, or given another date meanwhile by somebody who has a use for it.
    if (left === undefined || left.expiresAt?.getTime() !== project.expiresAt?.getTime()) {
      return null;
    }
    if (waited >= timing.removalMs) {
      return left.expiryBlocked ?? "It is still being removed.";
    }
    await sleep(polling.pollMs, undefined, { signal: work.signal });
  }
}
