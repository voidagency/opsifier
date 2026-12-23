import { z } from "zod";
import type { AppDeps } from "../../core/context";
import { AppError } from "../../core/errors";
import type { Redactor } from "../../core/tools";
import { serviceRedactor } from "../services/masking";
import { listServiceRecords } from "../services/repo";
import type { MoveContext } from "./context";
import { exportDatabase } from "./files";
import { probeSites } from "./probe";
import {
  assertQuiet,
  packProject,
  releaseServices,
  resumeServices,
  stopServices,
  surveyProject,
} from "./source";
import {
  discardArrivals,
  inspectArrivals,
  loadDatabase,
  prepareImage,
  receiveProject,
  settleServices,
  startServices,
} from "./target";
import {
  about,
  aboutArrivals,
  aboutServices,
  aboutVersion,
  packedProject,
  probed,
  reception,
  survey,
  surveyedService,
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

/** What a server can be asked to do of a move, whichever side of it it is on. */
export const operations = {
  // The server a project leaves.
  survey: operation({ input: ofProject, output: survey, reads: true, run: surveyProject }),
  pack: operation({ input: aboutServices, output: packedProject, run: packProject }),
  stop: operation({ input: aboutServices, output: nothing, run: stopServices }),
  export: operation({
    input: about.extend({ service: z.string() }),
    output: z.object({ bytes: z.number() }),
    run: exportDatabase,
  }),
  resume: operation({ input: aboutServices, output: nothing, finishes: true, run: resumeServices }),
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
  discard: operation({ input: aboutServices, output: nothing, finishes: true, run: discardArrivals }),

  // Both.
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
