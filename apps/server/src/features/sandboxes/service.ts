import {
  type createSandboxRequest,
  defaultSandboxLimits,
  type ProjectSummary,
  type Sandbox,
  type SandboxList,
  type SandboxModel,
  type SandboxRules,
  type SandboxState,
  type SaveSandboxModelRequest,
  type SaveSandboxRulesRequest,
} from "@opsifier/contract";
import { nanoid } from "nanoid";
import type { z } from "zod";
import type { ActionRow } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import { AppError, badRequest, conflict } from "../../core/errors";
import type { Access } from "../access/rules";
import { findAction } from "../actions/repo";
import { findNode } from "../nodes/repo";
import { isNameTaken, MAX_NAMES_TRIED, nameForCopy } from "../project-duplicate/names";
import { duplicateProject } from "../project-duplicate/service";
import { here, there } from "../project-duplicate/sides";
import { saveExpiry } from "../project-expiry/repo";
import { sweepNow } from "../project-expiry/service";
import type { ProjectRow } from "../projects/repo";
import { readSummaries } from "../projects/service";
import { requireProject } from "../services/service";
import { isOnFullServer } from "./disks";
import { modelUnfit, problemOf, serversOf } from "./fit";
import {
  addSandbox,
  changeSandbox,
  dropModel,
  dropSandbox,
  findAsked,
  findModel,
  findSandbox,
  forgetSandboxes,
  keepProject,
  listModels,
  listSandboxes,
  liveSandboxes,
  type ModelRow,
  projectOf,
  readRules,
  type SandboxRow,
  writeModel,
  writeRules,
} from "./repo";

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
/** How long one that has gone is still listed, for whoever comes back to see what became of it. */
const LISTED_MS = DAY_MS;
/** How long the panel remembers what was asked for under a key. */
const REMEMBERED_MS = 90 * DAY_MS;

export const timing = {
  /** How long the server of a model has to say whether a sandbox can be made of it. */
  fitMs: 60_000,
};

const isPast = (date: Date, now: number): boolean => date.getTime() <= now;

/** The key of a program that works in sandboxes only, which knows of its own and of no other. */
const keyOf = ({ principal }: Access) =>
  principal.kind === "token" && principal.sandboxModels !== null
    ? { id: principal.tokenId, models: principal.sandboxModels }
    : null;

/** Whoever asks, as a sandbox remembers them. */
const askerOf = ({ principal }: Access): Pick<SandboxRow, "tokenId" | "madeBy"> =>
  principal.kind === "token"
    ? { tokenId: principal.tokenId, madeBy: principal.tokenName }
    : { tokenId: null, madeBy: principal.user.email };

/** Those whose project is not made yet, or is about to be: nothing of them being there is no sign of their end. */
const beingMade = new WeakMap<AppDeps, Set<string>>();

function makingOf(deps: AppDeps): Set<string> {
  let ids = beingMade.get(deps);
  if (ids === undefined) {
    ids = new Set();
    beingMade.set(deps, ids);
  }
  return ids;
}

const ACTIVE: ReadonlySet<string> = new Set(["queued", "running"]);

/** Why the copy that was to make a sandbox did not. Null while it runs, and once it did. */
function failureOf(deps: AppDeps, { id, actionId }: SandboxRow): string | null {
  if (actionId === null) {
    return makingOf(deps).has(id) ? null : "The panel stopped before it was made.";
  }
  const action = findAction(deps.db, actionId);
  return action === undefined || ACTIVE.has(action.status) || action.status === "succeeded"
    ? null
    : (action.error ?? "Its copy was stopped.");
}

/** Stops the copy that makes a sandbox, when it still runs. */
function stopCopy(deps: AppDeps, { actionId }: SandboxRow): void {
  const action = actionId === null ? undefined : findAction(deps.db, actionId);
  if (action === undefined || !ACTIVE.has(action.status)) {
    return;
  }
  try {
    deps.actions.cancel(action.id);
  } catch {
    // Over by now, or as good as: its services are removed all the same.
  }
}

/** Has everything of a sandbox removed from now on, its volumes included. */
function removeNow(deps: AppDeps, row: SandboxRow): void {
  const now = new Date(deps.now());
  changeSandbox(deps.db, row.id, { expiresAt: now });
  stopCopy(deps, row);
  const project = projectOf(deps.db, row);
  if (project !== undefined) {
    saveExpiry(deps.db, project.name, { expiresAt: now, deleteVolumes: true }, now);
  }
  sweepNow(deps).catch((error: unknown) => {
    deps.logger.warn({ err: error, sandbox: row.id }, "Could not begin to remove a sandbox");
  });
}

/** One that somebody gave no date any more is theirs to keep: it is a project like any other, and nobody's key's. */
function letStay(deps: AppDeps, row: SandboxRow, project: ProjectRow): void {
  const now = new Date(deps.now());
  deps.db.transaction((tx) => {
    keepProject(tx, project.name, now);
    changeSandbox(tx, row.id, { endedAt: now });
  });
  deps.actions.record({
    type: "sandbox.keep",
    title: `Keep ${project.name}: it is a sandbox no more`,
    projectName: project.name,
  });
}

/**
 * Puts what is known of every sandbox in line with what became of it: one that could not be made is removed at
 * once, and so is any that is on a server about to be full. It says nothing of the others, and waits for nothing.
 */
export function settleSandboxes(deps: AppDeps): void {
  const now = deps.now();
  for (const row of liveSandboxes(deps.db)) {
    const project = projectOf(deps.db, row);
    if (project === undefined) {
      if (!makingOf(deps).has(row.id)) {
        const error = row.actionId === null ? failureOf(deps, row) : row.error;
        changeSandbox(deps.db, row.id, { error, endedAt: new Date(now) });
      }
    } else if (project.expiresAt === null) {
      letStay(deps, row, project);
    } else if (!isPast(project.expiresAt, now)) {
      const why =
        failureOf(deps, row) ??
        (isOnFullServer(deps, project.name) ? "Its server has no room left, so it was removed." : null);
      if (why !== null) {
        changeSandbox(deps.db, row.id, { error: why });
        removeNow(deps, row);
      }
    }
  }
  forgetSandboxes(deps.db, new Date(now - REMEMBERED_MS));
}

function stateOf(deps: AppDeps, row: SandboxRow, expiresAt: Date): SandboxState {
  if (row.error !== null) {
    return "failed";
  }
  if (row.endedAt !== null) {
    return "ended";
  }
  if (isPast(expiresAt, deps.now())) {
    return "ending";
  }
  const action = row.actionId === null ? undefined : findAction(deps.db, row.actionId);
  // The panel forgets an Action once it is old, and none that is under way.
  return row.actionId === null || ACTIVE.has(action?.status ?? "succeeded") ? "making" : "ready";
}

function toSandbox(deps: AppDeps, row: SandboxRow, summaries: ReadonlyMap<string, ProjectSummary>): Sandbox {
  const project = projectOf(deps.db, row);
  // Somebody can give it another date on its own page, as to any project.
  const expiresAt = project?.expiresAt ?? row.expiresAt;
  const { services = [] } = (project === undefined ? undefined : summaries.get(project.name)) ?? {};
  return {
    id: row.id,
    project: row.projectName,
    model: row.model,
    state: stateOf(deps, row, expiresAt),
    error: row.error ?? project?.expiryBlocked ?? null,
    madeBy: row.madeBy,
    createdAt: row.createdAt.toISOString(),
    expiresAt: expiresAt.toISOString(),
    endedAt: row.endedAt?.toISOString() ?? null,
    actionId: row.actionId,
    services: services.map(({ name, type, status }) => ({ name, type, status })),
  };
}

async function toSandboxes(deps: AppDeps, rows: readonly SandboxRow[]): Promise<Sandbox[]> {
  const names = rows.flatMap((row) => projectOf(deps.db, row)?.name ?? []);
  const summaries = await readSummaries(deps, names);
  return rows.map((row) => toSandbox(deps, row, summaries));
}

function toModel(deps: AppDeps, { projectName, memoryMb, cpus }: ModelRow): SandboxModel {
  const servers = serversOf(deps, projectName);
  return {
    project: projectName,
    memoryMb,
    cpus,
    node: servers.length === 1 ? (servers[0]?.name ?? null) : null,
    problem: problemOf(deps, requireProject(deps, projectName))?.problem ?? null,
  };
}

/** The rules, with what may be copied and what was. A program is told of what is its own only. */
export async function readAll(deps: AppDeps, access: Access): Promise<SandboxList> {
  settleSandboxes(deps);
  const key = keyOf(access);
  const rows = listSandboxes(deps.db, {
    tokenId: key?.id,
    endedSince: new Date(deps.now() - LISTED_MS),
  });
  return {
    rules: readRules(deps.db),
    held: liveSandboxes(deps.db).length,
    models: listModels(deps.db)
      .filter(({ projectName }) => key === null || key.models.includes(projectName))
      .map((row) => toModel(deps, row)),
    sandboxes: await toSandboxes(deps, rows),
  };
}

const noSuchSandbox = (): AppError => new AppError(404, "sandbox_not_found", "There is no such sandbox.");

function requireSandbox(deps: AppDeps, id: string, access: Access): SandboxRow {
  const row = findSandbox(deps.db, id);
  const key = keyOf(access);
  if (row === undefined || (key !== null && row.tokenId !== key.id)) {
    throw noSuchSandbox();
  }
  return row;
}

export async function readSandbox(deps: AppDeps, id: string, access: Access): Promise<Sandbox> {
  requireSandbox(deps, id, access);
  settleSandboxes(deps);
  const [sandbox] = await toSandboxes(deps, [requireSandbox(deps, id, access)]);
  if (sandbox === undefined) {
    throw noSuchSandbox();
  }
  return sandbox;
}

export function saveRules(
  deps: AppDeps,
  change: z.output<z.ZodType<SaveSandboxRulesRequest>>,
  actorEmail: string,
): SandboxRules {
  const before = readRules(deps.db);
  const after: SandboxRules = {
    on: change.on ?? before.on,
    limit: change.limit ?? before.limit,
    defaultHours: change.defaultHours ?? before.defaultHours,
    maxHours: change.maxHours ?? before.maxHours,
  };
  if (after.defaultHours > after.maxHours) {
    throw badRequest("validation_failed", "Some fields need attention.", {
      defaultHours: `At most ${after.maxHours}, the longest that can be asked for`,
    });
  }
  writeRules(deps.db, after, new Date(deps.now()));
  const terms = `${after.limit} at once, for ${after.defaultHours} h, at most ${after.maxHours} h`;
  deps.actions.record({
    type: "sandbox.settings",
    title: after.on
      ? `${before.on ? "Change" : "Turn on"} the sandboxes: ${terms}`
      : before.on
        ? "Turn off the sandboxes: no other is made"
        : `Change the sandboxes, which are off: ${terms}`,
    actorEmail,
  });
  return after;
}

/** Asks the server that runs a project whether a sandbox can be made of it. It alone sees all that the services do. */
async function assertFitThere(deps: AppDeps, project: string): Promise<void> {
  const [server] = serversOf(deps, project);
  const node = server === undefined || server.id === null ? undefined : findNode(deps.db, server.id);
  const side = node === undefined ? here(deps) : there(deps, node);
  await side.run("fit", { project }, { signal: AbortSignal.timeout(timing.fitMs), log: () => {} });
}

/** Lets programs have a project copied into sandboxes, or changes what these are held to. */
export async function saveModel(
  deps: AppDeps,
  projectName: string,
  change: SaveSandboxModelRequest,
  actorEmail: string,
): Promise<SandboxModel> {
  const project = requireProject(deps, projectName);
  const before = findModel(deps.db, projectName);
  if (before === undefined) {
    const unfit = problemOf(deps, project);
    if (unfit !== null) {
      throw modelUnfit(projectName, unfit);
    }
    await assertFitThere(deps, projectName);
    requireProject(deps, projectName);
  }
  const limits = {
    memoryMb: change.memoryMb ?? before?.memoryMb ?? defaultSandboxLimits.memoryMb,
    cpus: change.cpus ?? before?.cpus ?? defaultSandboxLimits.cpus,
  };
  writeModel(deps.db, projectName, limits, actorEmail, new Date(deps.now()));
  deps.actions.record({
    type: "sandbox.model",
    title: `Let programs copy ${projectName} into sandboxes, with ${limits.memoryMb} MB and ${limits.cpus} cores for each service`,
    projectName,
    actorEmail,
  });
  const row = findModel(deps.db, projectName);
  if (row === undefined) {
    throw noSuchModel();
  }
  return toModel(deps, row);
}

const noSuchModel = (): AppError =>
  new AppError(
    404,
    "sandbox_model_unknown",
    "There is no such model: a sandbox is a copy of a project that an administrator chose for it.",
  );

/** No other sandbox is made of it. Those there are stay until their time. */
export function removeModel(deps: AppDeps, projectName: string, actorEmail: string): void {
  if (!dropModel(deps.db, projectName)) {
    throw noSuchModel();
  }
  deps.actions.record({
    type: "sandbox.model",
    title: `Let programs copy ${projectName} into sandboxes no more`,
    projectName,
    actorEmail,
  });
}

/** « 45 min », « 3 h »: rounded up. */
function describeWait(ms: number): string {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  return minutes < 60 ? `${minutes} min` : `${Math.ceil(minutes / 60)} h`;
}

/** Everything about the request alone that keeps a sandbox from being made, and what it is made with. */
function assertMayMake(
  deps: AppDeps,
  { model, hours }: z.output<typeof createSandboxRequest>,
  access: Access,
): { row: ModelRow; expiresAt: Date } {
  const rules = readRules(deps.db);
  if (!rules.on) {
    throw conflict("sandboxes_off", "Sandboxes are turned off on this panel.");
  }
  const key = keyOf(access);
  const row = findModel(deps.db, model);
  if (row === undefined || (key !== null && !key.models.includes(model))) {
    throw noSuchModel();
  }
  if (hours !== undefined && hours > rules.maxHours) {
    throw badRequest("validation_failed", "Some fields need attention.", {
      hours: `At most ${rules.maxHours} hours on this panel`,
    });
  }
  const unfit = problemOf(deps, requireProject(deps, model));
  if (unfit !== null) {
    throw modelUnfit(model, unfit);
  }
  const live = liveSandboxes(deps.db);
  if (live.length >= rules.limit) {
    const next = Math.min(
      ...live.map((one) => (projectOf(deps.db, one)?.expiresAt ?? one.expiresAt).getTime()),
    );
    const wait = next - deps.now();
    throw new AppError(
      409,
      "sandbox_limit",
      `There are ${live.length} sandboxes already, and this panel holds ${rules.limit} at once. The next one to go does on ${new Date(next).toISOString()} at the latest.`,
      undefined,
      { "Retry-After": String(Math.max(1, Math.ceil(wait / 1000))) },
      { limit: rules.limit, wait: describeWait(wait) },
    );
  }
  return { row, expiresAt: new Date(deps.now() + (hours ?? rules.defaultHours) * HOUR_MS) };
}

/** Copies the model under a name nothing else has, on its server either. */
async function copyModel(
  deps: AppDeps,
  id: string,
  { projectName: model, memoryMb, cpus }: ModelRow,
  expiresAt: Date,
  access: Access,
  asker: AbortSignal,
): Promise<ActionRow> {
  const services = (await readSummaries(deps, [model])).get(model)?.services ?? [];
  const names = services.map(({ name }) => name);
  const tried = new Set<string>();
  for (;;) {
    const taken = [...liveSandboxes(deps.db).map(({ projectName }) => projectName), ...tried];
    const name = nameForCopy(deps.db, { source: model, word: "sandbox", services: names }, taken);
    tried.add(name);
    changeSandbox(deps.db, id, { projectName: name });
    try {
      return await duplicateProject(
        deps,
        model,
        {
          name,
          data: "copy",
          deploy: true,
          expiry: { expiresAt: expiresAt.toISOString(), deleteVolumes: true },
          closedNetwork: true,
        },
        access,
        access.principal.kind === "session" ? access.principal.user.email : undefined,
        asker,
        { id, limits: { memoryMb, cpus } },
      );
    } catch (error) {
      const isTaken = error instanceof AppError && isNameTaken(error.code);
      if (!isTaken || tried.size >= MAX_NAMES_TRIED) {
        throw error;
      }
    }
  }
}

/**
 * Copies a model into a project of its own, which reaches nothing outside and goes at its time with all it holds.
 * It is answered as soon as nothing stands in the way: the data and the services come after. `asker` lets go when
 * nobody waits for the answer any more, and nothing was made by then.
 */
export async function createSandbox(
  deps: AppDeps,
  request: z.output<typeof createSandboxRequest>,
  access: Access,
  asker: AbortSignal,
): Promise<Sandbox> {
  settleSandboxes(deps);
  const { model, requestKey = null } = request;
  const by = askerOf(access);
  const before = requestKey === null ? undefined : findAsked(deps.db, by, requestKey);
  if (before !== undefined) {
    if (before.model !== model) {
      throw conflict(
        "key_reused",
        `The request key ${requestKey} was for a sandbox of ${before.model}. Choose one for each request.`,
        { requestKey: "Already used for another request" },
        { key: requestKey ?? "" },
      );
    }
    return readSandbox(deps, before.id, access);
  }
  const made = assertMayMake(deps, request, access);
  // Nothing is waited for between the count above and this row, which is what the next request counts.
  const { id } = addSandbox(deps.db, {
    id: nanoid(),
    projectName: "",
    model,
    ...by,
    requestKey,
    createdAt: new Date(deps.now()),
    expiresAt: made.expiresAt,
  });
  makingOf(deps).add(id);
  try {
    const action = await copyModel(deps, id, made.row, made.expiresAt, access, asker);
    changeSandbox(deps.db, id, { actionId: action.id });
  } catch (error) {
    dropSandbox(deps.db, id);
    throw error;
  } finally {
    makingOf(deps).delete(id);
  }
  const row = findSandbox(deps.db, id);
  if (row !== undefined && isPast(row.expiresAt, deps.now())) {
    // Somebody ended it meanwhile, when there was nothing of it to remove yet.
    removeNow(deps, row);
  }
  return readSandbox(deps, id, access);
}

/** Removes a sandbox now rather than at its time. Asked again, it only says how far that has got. */
export async function endSandbox(deps: AppDeps, id: string, access: Access): Promise<Sandbox> {
  requireSandbox(deps, id, access);
  // Somebody may have just chosen to keep it: it is a sandbox no more, and nobody's to remove from here.
  settleSandboxes(deps);
  const row = requireSandbox(deps, id, access);
  const expiresAt = projectOf(deps.db, row)?.expiresAt ?? row.expiresAt;
  if (row.endedAt === null && !isPast(expiresAt, deps.now())) {
    deps.actions.record({
      type: "sandbox.end",
      title: `Remove the sandbox ${row.projectName}`,
      ...(row.projectName === "" ? {} : { projectName: row.projectName }),
      actorEmail: access.principal.kind === "session" ? access.principal.user.email : undefined,
    });
    removeNow(deps, row);
  }
  return readSandbox(deps, id, access);
}

const EVERY_MS = 60_000;

/**
 * Keeps up with every sandbox: one that ends goes on to do so as soon as each step is over. Stopped, it lets what it
 * was at come to its end, and starts nothing more.
 */
export function followSandboxes(deps: AppDeps): () => Promise<void> {
  let isStopped = false;
  const working = new Set<Promise<void>>();
  /** What goes wrong here is for the log alone: the next minute looks at everything again. */
  const attempt = async (work: () => void | Promise<void>): Promise<void> => {
    if (isStopped) {
      return;
    }
    try {
      await work();
    } catch (error) {
      deps.logger.warn({ err: error }, "Could not go through the sandboxes");
    }
  };
  const start = (work: () => void | Promise<void>): void => {
    const attempted: Promise<void> = attempt(work).finally(() => working.delete(attempted));
    working.add(attempted);
  };
  const settle = () => settleSandboxes(deps);
  const hear = async ({ projectName, status }: ActionRow): Promise<void> => {
    const row =
      projectName === null
        ? undefined
        : liveSandboxes(deps.db).find((sandbox) => sandbox.projectName === projectName);
    if (row === undefined) {
      return;
    }
    settle();
    // Not after what failed: what does so at once would have its next try do so at once as well.
    if (
      (status === "succeeded" || status === "cancelled") &&
      isPast(projectOf(deps.db, row)?.expiresAt ?? row.expiresAt, deps.now())
    ) {
      await sweepNow(deps);
      await attempt(settle);
    }
  };
  // Heard while the engine still counts the Action among those that run: what follows it comes a moment later.
  const later = (action: ActionRow) => void setImmediate(() => start(() => hear(action)));
  const timer = setInterval(() => start(settle), EVERY_MS);
  timer.unref();
  const stops = [deps.actions.onFinished(later), deps.actions.onEndedElsewhere(later)];
  return async () => {
    isStopped = true;
    clearInterval(timer);
    for (const stop of stops) {
      stop();
    }
    await Promise.all(working);
  };
}
