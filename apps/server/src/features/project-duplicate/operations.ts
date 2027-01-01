import { z } from "zod";
import type { AppDeps } from "../../core/context";
import type { WorkContext } from "../nodes/work";
import { privateNetworkOf } from "../private-network/network";
import { reachOthers } from "../private-network/reach";
import { assertSandboxFit, carryData, deployCopied, lookForTrial, planPart, writePart } from "./part";
import {
  askedAbout,
  askedData,
  askedDeployment,
  askedFit,
  askedPlan,
  askedReach,
  askedServices,
  plannedPart,
  triableServices,
  unreached,
} from "./wire";

interface Operation<I extends z.ZodType, O extends z.ZodType> {
  input: I;
  output: O;
  /** Goes on to its end when nobody waits for it any more: half done, it would leave half a copy. */
  finishes?: boolean;
  run(deps: AppDeps, input: z.output<I>, ctx: WorkContext): Promise<z.output<O>>;
}

const operation = <I extends z.ZodType, O extends z.ZodType>(definition: Operation<I, O>) => definition;

const nothing = z.object({});

/** What a server can be asked to do of a copy, in this order. */
export const operations = {
  /** Whether a sandbox can be made of what the server has of the project, before there is any copy. */
  fit: operation({
    input: askedFit,
    output: nothing,
    run: async (deps, { project }) => {
      await assertSandboxFit(deps, project);
      return {};
    },
  }),
  /** What the copy of each service would touch out of the copy, for whoever is to try something on it. */
  trial: operation({
    input: askedFit,
    output: triableServices,
    run: async (deps, { project }) => ({ services: await lookForTrial(deps, project) }),
  }),
  plan: operation({ input: askedPlan, output: plannedPart, run: planPart }),
  write: operation({
    input: askedServices,
    output: nothing,
    finishes: true,
    run: async (deps, input) => {
      await writePart(deps, input);
      return {};
    },
  }),
  /** Puts the private network in line with what the copy has on each server by now. */
  network: operation({
    input: askedAbout,
    output: nothing,
    run: async (deps) => {
      await privateNetworkOf(deps).ensure();
      return {};
    },
  }),
  carry: operation({
    input: askedData,
    output: nothing,
    run: async (deps, input, ctx) => {
      await carryData(deps, input, ctx);
      return {};
    },
  }),
  reach: operation({
    input: askedReach,
    output: unreached,
    run: async (deps, { services }, { signal }) => ({
      missing: (await reachOthers(deps, services, signal)).map(({ name }) => name),
    }),
  }),
  deploy: operation({
    input: askedDeployment,
    output: nothing,
    run: async (deps, input, ctx) => {
      await deployCopied(deps, input, ctx);
      return {};
    },
  }),
} as const;

export type OperationName = keyof typeof operations;
export type InputOf<N extends OperationName> = z.input<(typeof operations)[N]["input"]>;
export type OutputOf<N extends OperationName> = z.output<(typeof operations)[N]["output"]>;

export const isOperation = (name: string): name is OperationName => Object.hasOwn(operations, name);

/** Runs one on this server. What it is given and what it answers are both checked. */
export async function perform<N extends OperationName>(
  deps: AppDeps,
  name: N,
  input: InputOf<N>,
  ctx: WorkContext,
): Promise<OutputOf<N>> {
  const { run, output, input: schema } = operations[name] as unknown as Operation<z.ZodType, z.ZodType>;
  return output.parse(await run(deps, schema.parse(input), ctx)) as OutputOf<N>;
}
