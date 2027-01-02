import { setTimeout as sleep } from "node:timers/promises";
import type {
  ActionDetail,
  ActionEntry,
  ApiError,
  MountSpec,
  ProjectSummary,
  ScriptList,
  ScriptRunDetail,
  SeriesPoint,
  ServiceDetail,
  SourceSettings,
  StartedScriptRun,
  StartReadyRunRequest,
  StartTestRunRequest,
  StorageDocument,
  TestRunDetail,
} from "@opsifier/contract";
import type { SelfCall } from "../requests/self";
import { imageRepositoryOf } from "../service-tabs/source/identity";
import { pagePoints, point, pointsSaid, type Ran, readPoints, readyPoints } from "./points";
import type { Check, Step } from "./recipe";

export const timing = {
  /** Between two looks at an Action. */
  pollMs: 1_000,
  /** How long a server may leave a question about its own work unanswered, as while it restarts. */
  lostMs: 5 * 60_000,
  /** How long a service that was just deployed has to answer, before a script looks at it all the same. */
  startMs: 45_000,
  /** Between two looks at whether it does. The panel asks it no more often than every 15 seconds. */
  startPollMs: 3_000,
};

/** What keeps a project from being looked at, in words for whoever asked. */
export class Undone extends Error {
  override readonly name = "Undone";
}

/** Who asks, and what they are told of. Every call is one they could make by hand. */
export interface Work {
  call: SelfCall;
  /** Aborted when somebody stops the series. */
  signal: AbortSignal;
  log(line: string): void;
  /** The services that this work deployed, and that nobody has waited for yet. */
  starting: Set<string>;
  /** Those that it deployed since their pages were last opened. */
  unseen: Set<string>;
}

const API = "/api/v1";
/** The one script a copy is given, written over for each use. */
const SCRIPT = "opsifier-series";
const ACTIVE: ReadonlySet<string> = new Set(["queued", "running"]);

export const at = (project: string, service: string): string =>
  `${API}/projects/${project}/services/${service}`;

function saidBy(answer: unknown): string | null {
  const error = (answer as Partial<ApiError> | null)?.error;
  if (error === undefined) {
    return null;
  }
  // What a request says of its fields is what is wrong with it.
  const fields = Object.values(error.fields ?? {});
  return fields.length === 0 ? error.message : `${error.message} ${fields.join(" ")}`;
}

/** Makes a call. One that is refused says so in the words of the answer. */
export async function ask<T>(work: Work, method: string, path: string, body?: unknown): Promise<T> {
  work.signal.throwIfAborted();
  const { status, answer } = await work.call(method, path, body, work.signal);
  if (status >= 400) {
    throw new Undone(saidBy(answer) ?? `The panel answered with the error ${status}.`);
  }
  return answer as T;
}

/**
 * Follows an Action to its end, however it ends. When somebody stops the series, it is stopped first: nothing goes on
 * that nobody waits for.
 */
export async function followToEnd(work: Work, begun: Pick<ActionEntry, "id" | "status" | "error">) {
  const path = `${API}/actions/${begun.id}`;
  let action = begun;
  let lostFor = 0;
  try {
    while (ACTIVE.has(action.status)) {
      await sleep(timing.pollMs, undefined, { signal: work.signal });
      const { status, answer } = await work.call("GET", `${path}?lines=1`);
      if (status < 400) {
        action = answer as ActionEntry;
        lostFor = 0;
      } else if (status < 500 || lostFor >= timing.lostMs) {
        throw new Undone(saidBy(answer) ?? `The panel answered with the error ${status}.`);
      } else {
        lostFor += timing.pollMs;
      }
    }
  } catch (error) {
    if (work.signal.aborted) {
      // One that is over by now, or past stopping, says so, and that is as good.
      await work.call("POST", `${path}/cancel`, {});
    }
    throw error;
  }
  return action;
}

/** Follows an Action that has to succeed. */
export async function follow(
  work: Work,
  begun: Pick<ActionEntry, "id" | "status" | "error" | "title">,
): Promise<void> {
  const { status, error } = await followToEnd(work, begun);
  if (status !== "succeeded") {
    throw new Undone(
      `${begun.title}: ${error ?? (status === "cancelled" ? "somebody stopped it." : status)}`,
    );
  }
}

export const readProject = (work: Work, project: string): Promise<ProjectSummary> =>
  ask(work, "GET", `${API}/projects/${project}`);

export async function deploy(work: Work, project: string, service: string): Promise<void> {
  const path = at(project, service);
  await follow(work, await ask<ActionEntry>(work, "POST", `${path}/deploy`, {}));
  noteDeployed(work, project, service);
}

export function noteDeployed(work: Work, project: string, service: string): void {
  work.starting.add(at(project, service));
  work.unseen.add(at(project, service));
}

/**
 * Gives all that was just deployed the time to answer, since one service can need another: what is looked at is what
 * they do, and not how long they take to start. One that never answers, as many a worker, is waited for once.
 */
async function untilTheyAnswer(work: Work): Promise<void> {
  for (let waited = 0; work.starting.size > 0; waited += timing.startPollMs) {
    const silent: string[] = [];
    for (const path of work.starting) {
      const { name, answering } = await ask<ServiceDetail>(work, "GET", path);
      if (answering === false) {
        silent.push(name);
      } else {
        work.starting.delete(path);
      }
    }
    if (silent.length === 0) {
      return;
    }
    if (waited >= timing.startMs) {
      work.log(`${silent.join(", ")} did not answer in time`);
      work.starting.clear();
      return;
    }
    if (waited === 0) {
      work.log(`Waiting for ${silent.join(", ")} to answer`);
    }
    await sleep(timing.startPollMs, undefined, { signal: work.signal });
  }
}

/** Has a service that runs take in what was changed in it. One that doesn't will find it when it starts. */
async function takeIn(work: Work, project: string, service: string): Promise<void> {
  const { services } = await readProject(work, project);
  const found = services.find(({ name }) => name === service);
  if (found !== undefined && found.status !== "undeployed" && found.status !== "stopped") {
    await deploy(work, project, service);
  }
}

/**
 * What a script printed, out of the log of its Action, where the secrets of its service are hidden: a run keeps its
 * own output as it came, and what a series finds is there for every administrator to read and to pass on.
 */
export function printedIn(
  { log, logTruncated }: Pick<ActionDetail, "log" | "logTruncated">,
  { note, outputComplete }: Pick<ScriptRunDetail, "note" | "outputComplete">,
): Pick<Ran, "output" | "truncated"> {
  const lines = log.trimEnd().split("\n");
  // The last line is the panel's, and so is all that comes before the script had a task to run in.
  const printed = lines.slice(lines.findIndex((line) => line.startsWith("Task: ")) + 1, -1);
  if (note !== null && printed.at(-1) === note.message) {
    printed.pop();
  }
  return { output: printed.join("\n"), truncated: logTruncated || !outputComplete };
}

/** A script that ran, and what it printed. */
interface RanScript extends Pick<Ran, "output" | "truncated"> {
  run: Pick<ScriptRunDetail, "status" | "exitCode" | "note" | "maxDurationSeconds">;
}

/** Runs a script the service has, and gives back all that is known of how it went. */
async function runSaved(work: Work, project: string, service: string, script: string): Promise<RanScript> {
  await untilTheyAnswer(work);
  const runs = `${at(project, service)}/script-runs`;
  const started = await ask<StartedScriptRun>(work, "POST", runs, { script });
  await followToEnd(work, started);
  const run = await ask<ScriptRunDetail>(work, "GET", `${runs}/${started.run.id}`);
  return { run, ...printedIn(await ask<ActionDetail>(work, "GET", `${API}/actions/${started.id}`), run) };
}

/** Runs a script that is only the recipe's. It is saved in the service, which is a copy, and goes with it. */
async function runGiven(
  work: Work,
  project: string,
  service: string,
  { script, minutes }: { script: string; minutes: number },
): Promise<RanScript> {
  const path = `${at(project, service)}/scripts`;
  const { scripts } = await ask<ScriptList>(work, "GET", path);
  const index = scripts.findIndex(({ name }) => name === SCRIPT);
  const spec = { name: SCRIPT, script, maxDurationSeconds: minutes * 60 };
  await (index === -1 ? ask(work, "POST", path, spec) : ask(work, "PUT", `${path}/${index}`, spec));
  return runSaved(work, project, service, SCRIPT);
}

const lastLineOf = (output: string): string => output.trimEnd().split("\n").at(-1)?.trim() ?? "";

/** Why a script that a copy counts on did not do what it is for. */
function failureOf({ run: { status, exitCode, note }, output }: RanScript): string {
  const last = lastLineOf(output);
  const why = exitCode === null ? (note?.message ?? status) : `it ended with the code ${exitCode}.`;
  return last === "" ? why : `${why} Its last line: ${last.slice(0, 300)}`;
}

async function setImage(work: Work, project: string, service: string, image: string): Promise<void> {
  const path = `${at(project, service)}/source`;
  const { source } = await ask<SourceSettings>(work, "GET", path);
  // The access to a private repository holds for its other versions, as long as it is named again.
  const username =
    source?.type === "image" &&
    source.username !== null &&
    imageRepositoryOf(source.image) === imageRepositoryOf(image)
      ? { username: source.username }
      : {};
  await ask(work, "PUT", path, { type: "image", image, ...username });
  await takeIn(work, project, service);
}

async function putFile(
  work: Work,
  project: string,
  service: string,
  { path: mountPath, content }: { path: string; content: string },
): Promise<void> {
  const path = `${at(project, service)}/storage`;
  const { mounts } = await ask<StorageDocument>(work, "GET", path);
  const index = mounts.findIndex((mount) => mount.mountPath === mountPath);
  const there = mounts[index];
  if (there !== undefined && there.type !== "file") {
    throw new Undone(`${mountPath} is a folder that ${service} keeps, and no file can take its place.`);
  }
  const mount: MountSpec = { type: "file", mountPath, content };
  await (there === undefined
    ? ask(work, "POST", `${path}/mounts`, mount)
    : ask(work, "PUT", `${path}/mounts/${index}`, mount));
  await takeIn(work, project, service);
}

/** Does one thing to a copy. What doesn't come off leaves nothing to check. */
export async function doStep(work: Work, copy: string, step: Step): Promise<void> {
  switch (step.do) {
    case "start":
      for (const service of step.services) {
        work.log(`Starting ${service}`);
        await deploy(work, copy, service);
      }
      return;
    case "script": {
      work.log(`Running a script in ${step.service}`);
      const ran = await runGiven(work, copy, step.service, step);
      if (ran.run.status !== "succeeded") {
        throw new Undone(`The script to run in ${step.service} did not come off: ${failureOf(ran)}`);
      }
      return;
    }
    case "image":
      work.log(`Giving ${step.service} the image ${step.image}`);
      return setImage(work, copy, step.service, step.image);
    case "file":
      work.log(`Putting ${step.path} in ${step.service}`);
      return putFile(work, copy, step.service, step);
  }
}

/** What a script's run says. Whatever cut it short leaves something that was not looked at. */
function pointsOf(check: Check, { run, output, truncated }: RanScript): SeriesPoint[] {
  const { status, exitCode, note } = run;
  if (status === "timed_out") {
    const minutes = String(Math.round(run.maxDurationSeconds / 60));
    return [...pointsSaid(check.name, output).points, point(check.name, "undone", "time_limit", minutes)];
  }
  if (exitCode === null || (status !== "succeeded" && status !== "failed")) {
    return [point(check.name, "undone", "not_run", note?.message ?? status)];
  }
  return readPoints(check.name, { output, exitCode, truncated });
}

/** Has a browser look at the site of a service, and gives back all that it found. */
async function lookAt(
  work: Work,
  project: string,
  service: string,
  asked: Extract<StartTestRunRequest, { kind: "pages" }> | StartReadyRunRequest,
): Promise<TestRunDetail> {
  const path = at(project, service);
  const runs = `${path}/tests/runs`;
  await untilTheyAnswer(work);
  // Its port can answer a while before its pages do.
  const justDeployed = work.unseen.delete(path);
  const request: StartTestRunRequest = { ...asked, ...(justDeployed ? { justDeployed } : {}) };
  const ended = await followToEnd(work, await ask<ActionEntry>(work, "POST", runs, request));
  const { status, answer } = await work.call("GET", `${runs}/${ended.id}`);
  // A run that never opened a page keeps no record of itself.
  if (status >= 400) {
    throw new Undone(ended.error ?? "The pages were not opened.");
  }
  return answer as TestRunDetail;
}

async function pointsBy(work: Work, project: string, check: Check): Promise<SeriesPoint[]> {
  switch (check.how) {
    case "script":
      return pointsOf(check, await runGiven(work, project, check.service, check));
    case "run":
      return pointsOf(check, await runSaved(work, project, check.service, check.run));
    case "pages":
      return pagePoints(
        check.pages,
        await lookAt(work, project, check.service, { kind: "pages", paths: check.pages }),
      );
    case "ready":
      return readyPoints(check.name, await lookAt(work, project, check.service, check.request));
  }
}

/** All that a check said, and how long it took to say it. */
export interface Made {
  points: SeriesPoint[];
  seconds: number;
}

/** Makes one check. What keeps it from being made is what it says: the others are made all the same. */
export async function makeCheck(work: Work, project: string, check: Check): Promise<Made> {
  const from = performance.now();
  let points: SeriesPoint[];
  try {
    points = await pointsBy(work, project, check);
  } catch (error) {
    if (work.signal.aborted || !(error instanceof Undone)) {
      throw error;
    }
    points = [point(check.name, "undone", "not_run", error.message)];
  }
  return { points, seconds: Math.round((performance.now() - from) / 100) / 10 };
}

/** Says at once which scripts of a service a recipe runs, and nobody saved there: not once a copy of it is made. */
export async function assertScriptsThere(work: Work, project: string, checks: Check[]): Promise<void> {
  for (const check of checks) {
    if (check.how === "run") {
      const { scripts } = await ask<ScriptList>(work, "GET", `${at(project, check.service)}/scripts`);
      if (!scripts.some(({ name }) => name === check.run)) {
        throw new Undone(`${check.service} has no script named ${check.run}.`);
      }
    }
  }
}
