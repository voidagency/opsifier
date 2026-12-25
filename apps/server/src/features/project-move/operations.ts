import { z } from "zod";
import type { AppDeps } from "../../core/context";
import { AppError } from "../../core/errors";
import type { Redactor } from "../../core/tools";
import { privateNetworkOf } from "../private-network/network";
import { meetOthers, reachOthers } from "../private-network/reach";
import { serviceRedactor } from "../services/masking";
import { listServiceRecords } from "../services/repo";
import type { MoveContext } from "./context";
import { exportDatabase } from "./files";
import { probeSites } from "./probe";
import {
  assertQuiet,
  packProject,
  readPlatforms,
  releaseServices,
  resumeServices,
  stopServices,
  surveyProject,
  wakeServices,
} from "./source";
import {
  discardArrivals,
  inspectArrivals,
  keepArrivals,
  loadDatabase,
  prepareImage,
  receiveProject,
  settleServices,
  startServices,
} from "./target";
import { findUses } from "./uses";
import {
  about,
  aboutArrivals,
  aboutDistant,
  aboutServers,
  aboutServices,
  aboutVersion,
  askedUses,
  packedProject,
  probed,
  publishedImages,
  reception,
  startedAgain,
  survey,
  surveyedService,
  uses,
} from "./wire";

interface Operation<I extends z.ZodType, O extends z.ZodType> {
  input: I;
  output: O;
  /**
   * Goes on to its end when nobody waits for it any more. Half done, it would leave services neither here
   * nor there, and asking for it again finds it done.
   */
  finishes?: boolean;
  /** Changes nothing, so it waits for nothing. */
  reads?: boolean;
  run(deps: AppDeps, input: z.output<I>, ctx: MoveContext): Promise<z.output<O>>;
}

const operation = <I extends z.ZodType, O extends z.ZodType>(definition: Operation<I, O>) => definition;

const nothing = z.object({});
const ofProject = about.pick({ project: true });

/** What a server can be asked to do of a move, whichever part it has in it. */
export const operations = {
  // The server a project leaves.
  survey: operation({
    input: ofProject.extend({ service: z.string().optional() }),
    output: survey,
    reads: true,
    run: surveyProject,
  }),
  published: operation({
    input: ofProject.extend({ services: z.array(z.string()) }),
    output: publishedImages,
    reads: true,
    run: readPlatforms,
  }),
  pack: operation({ input: aboutServices, output: packedProject, run: packProject }),
  stop: operation({ input: aboutServices, output: nothing, run: stopServices }),
  export: operation({
    input: about.extend({ service: z.string() }),
    output: z.object({ bytes: z.number() }),
    run: exportDatabase,
  }),
  resume: operation({ input: aboutServices, output: startedAgain, finishes: true, run: resumeServices }),
  release: operation({ input: aboutServices, output: nothing, finishes: true, run: releaseServices }),

  // The server it goes to.
  inspect: operation({
    input: ofProject.extend({ services: z.array(surveyedService) }),
    output: reception,
    reads: true,
    run: inspectArrivals,
  }),
  receive: operation({
    input: about.extend(packedProject.shape),
    output: nothing,
    finishes: true,
    run: receiveProject,
  }),
  prepare: operation({ input: aboutVersion, output: nothing, run: prepareImage }),
  load: operation({ input: aboutVersion, output: nothing, run: loadDatabase }),
  start: operation({ input: aboutArrivals, output: nothing, run: startServices }),
  settle: operation({ input: aboutServices, output: nothing, finishes: true, run: settleServices }),
  discard: operation({
    /** `last` when the first server is not this panel's any more, and nothing else has what was copied. */
    input: aboutServices.extend({ last: z.boolean() }),
    output: z.object({ kept: z.array(z.string()) }),
    finishes: true,
    run: discardArrivals,
  }),
  keep: operation({
    input: aboutServices,
    output: z.object({ whole: z.boolean() }),
    finishes: true,
    run: keepArrivals,
  }),

  // Any server that has something of the project.
  uses: operation({ input: askedUses, output: uses, reads: true, run: findUses }),
  wake: operation({ input: aboutServices, output: startedAgain, finishes: true, run: wakeServices }),
  network: operation({
    input: about,
    output: nothing,
    run: async (deps) => {
      await privateNetworkOf(deps).ensure();
      return {};
    },
  }),
  meet: operation({
    input: aboutServers,
    output: z.object({ missing: z.array(z.string()) }),
    run: async (deps, { addresses }, { signal }) => ({
      missing: await meetOthers(deps, addresses, signal),
    }),
  }),
  reach: operation({
    input: aboutDistant,
    output: z.object({ missing: z.array(z.string()) }),
    run: async (deps, { services }, { signal }) => ({
      missing: (await reachOthers(deps, services, signal)).map(({ name }) => name),
    }),
  }),
  quiet: operation({ input: about, output: nothing, run: assertQuiet }),
  probe: operation({
    input: aboutServices,
    output: z.object({ sites: z.array(probed) }),
    run: probeSites,
  }),
} as const;

export type OperationName = keyof typeof operations;
export type InputOf<N extends OperationName> = z.input<(typeof operations)[N]["input"]>;
export type OutputOf<N extends OperationName> = z.output<(typeof operations)[N]["output"]>;

export const isOperation = (name: string): name is OperationName => Object.hasOwn(operations, name);

/** What a server is at, by project. One thing after the other: what is asked again waits for the first. */
const turns = new WeakMap<AppDeps, Map<string, Promise<unknown>>>();

export async function inTurn<T>(deps: AppDeps, project: string, work: () => Promise<T>): Promise<T> {
  const known = turns.get(deps) ?? new Map<string, Promise<unknown>>();
  turns.set(deps, known);
  const turn = (known.get(project) ?? Promise.resolve()).then(work);
  const settled = turn.catch(() => {});
  known.set(project, settled);
  try {
    return await turn;
  } finally {
    if (known.get(project) === settled) {
      known.delete(project);
    }
  }
}

/** Hides what the project's services were given, wherever it shows up in what one of them prints. */
function redactorOf(deps: AppDeps, project: string): (text: string) => string {
  let redactors: Redactor[] = [];
  let known = -1;
  return (text) => {
    const records = listServiceRecords(deps.db, project);
    if (known !== records.length) {
      redactors = records.map(({ name }) =>
        serviceRedactor(deps, { projectName: project, serviceName: name }),
      );
      known = records.length;
    }
    return redactors.reduce((shown, redactor) => redactor.apply(shown), text);
  };
}

/** The same failure, without what a tool may have repeated in it. */
function withoutSecrets(error: unknown, hide: (text: string) => string): unknown {
  if (!(error instanceof Error)) {
    return error;
  }
  const message = hide(error.message);
  if (message === error.message) {
    return error;
  }
  return error instanceof AppError
    ? new AppError(error.status, error.code, message, undefined, undefined, error.params)
    : new Error(message);
}

/** Runs an operation on this server. What it is given and what it answers are both checked. */
export async function perform<N extends OperationName>(
  deps: AppDeps,
  name: N,
  input: InputOf<N>,
  ctx: MoveContext,
): Promise<OutputOf<N>> {
  const {
    run,
    output,
    reads,
    input: schema,
  } = operations[name] as unknown as Operation<z.ZodType, z.ZodType>;
  const asked = schema.parse(input) as { project: string };
  const hide = redactorOf(deps, asked.project);
  const own: MoveContext = { signal: ctx.signal, log: (line) => ctx.log(hide(line)) };
  const work = async () => {
    ctx.signal.throwIfAborted();
    try {
      return output.parse(await run(deps, asked, own)) as OutputOf<N>;
    } catch (error) {
      throw withoutSecrets(error, hide);
    }
  };
  return reads === true ? work() : inTurn(deps, asked.project, work);
}
