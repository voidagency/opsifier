import { access, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { type LoadFailure, loadFailure, loadStep } from "@opsifier/contract";
import { z } from "zod";
import type { ActionContext } from "../../../core/actions";
import type { AppDeps } from "../../../core/context";
import { simulatedPanelImage } from "../../mailbox/fake";
import { helperImage } from "../../server/disk";
import { runTestContainer, type TestFolder } from "../site-tests/container";
import { endedWith, lastWords } from "../site-tests/docker";
import type { SiteCookie, SitePassword } from "../site-tests/site";
import { simulateLoad, simulateWatch } from "./simulated";

const SECOND_MS = 1000;
/** How long the copies, and the site through its proxy, get to show their first page. */
const START_MS = 60 * SECOND_MS;
/** What the container itself takes, and its last page. */
const AROUND_MS = 90 * SECOND_MS;

/** How each copy is asked for a page: as its proxy would, which is told here in full. */
export interface Visited {
  origin: string;
  service: string;
  port: number;
  protocol: "http" | "https";
  /** What the proxy takes off the front of a path, then what it puts there. Empty for neither. */
  strip: string;
  prefix: string;
}

export interface LoadInput extends Visited {
  mode: "load";
  paths: readonly string[];
  copies: number;
  visitors: number;
  seconds: number;
  uncached: boolean;
  warmMs: number;
  startMs: number;
}

export interface WatchInput {
  mode: "watch";
  origin: string;
  copies: number;
  /** Where the proxy is. Null when everything is simulated. */
  address: string | null;
  cookies: readonly SiteCookie[];
  credentials: SitePassword | null;
  paths: readonly string[];
  visitors: number;
  pauseMs: number;
  /** Ends it, once this file is there. */
  endFile: string;
  maxMs: number;
  startMs: number;
}

const problem = z.object({
  code: z.enum(["page", "sent-away", "copies", "not-ready"]),
  path: z.string().optional(),
  what: z.string().optional(),
  wanted: z.number().optional(),
  found: z.number().optional(),
});

const loadResult = z.object({
  paths: z.array(z.string()),
  ...loadStep.pick({
    requests: true,
    failed: true,
    perSecond: true,
    p50Ms: true,
    p95Ms: true,
    p99Ms: true,
    failures: true,
    pages: true,
  }).shape,
  startedAt: z.number(),
  endedAt: z.number(),
  askerBusy: z.number().nullable(),
});
export type LoadResult = z.infer<typeof loadResult>;

const watchResult = z.object({
  answers: z.array(z.object({ at: z.number(), isGood: z.boolean(), what: z.string() })),
});
export type Answer = z.infer<typeof watchResult>["answers"][number];

/** What came back in place of a page, in words. */
function saidOf(what: string | undefined): string {
  switch (what) {
    case "timeout":
      return "did not answer in time";
    case "cut":
      return "gave no answer";
    case "redirects":
      return "sends its visitor on without an end";
    default:
      return `answered ${what ?? "nothing"}`;
  }
}

function describeProblem({ code, path, what, wanted, found }: z.infer<typeof problem>): string {
  switch (code) {
    case "page":
      return `${path} ${saidOf(what)}. Only a page that opens for everyone can be measured.`;
    case "sent-away":
      return `${path} sends its visitor to ${what}, which is another site. Choose a page of this one.`;
    case "copies":
      return `${found} of ${wanted} copies could be reached on the project's network. Deploy the service again, then try.`;
    case "not-ready":
      return `A copy did not show ${path} within a minute of its start: it ${saidOf(what)}.`;
  }
}

async function readResult<T>(folder: TestFolder, schema: z.ZodType<T>): Promise<T | null> {
  const text = await readFile(join(folder.output, "load.json"), "utf8").catch(() => null);
  if (text === null) {
    return null;
  }
  const json: unknown = JSON.parse(text);
  const stopped = z.object({ problem }).safeParse(json);
  if (stopped.success) {
    throw new Error(describeProblem(stopped.data.problem));
  }
  return schema.parse(json);
}

/** Runs the program that plays the visitors, in a container like those of the tests, and reads what it saw. */
async function play<T>(
  deps: AppDeps,
  ctx: ActionContext,
  folder: TestFolder,
  input: LoadInput | WatchInput,
  network: readonly string[],
  timeoutMs: number,
  schema: z.ZodType<T>,
): Promise<T> {
  const image = (await helperImage(deps)) ?? simulatedPanelImage(deps);
  if (image === null) {
    throw new Error("The panel does not know which image it runs, and takes its visitors from it.");
  }
  const { exitCode, tail } = await runTestContainer(deps, ctx, folder, {
    image,
    script: "load.mjs",
    input,
    network,
    readOnly: true,
    timeoutMs,
  });
  if (deps.tools.kind === "fake" && exitCode === 0) {
    await (input.mode === "load" ? simulateLoad(folder, input) : simulateWatch(folder, input, ctx.signal));
  }
  const result = exitCode === 0 ? await readResult(folder, schema) : null;
  if (result === null) {
    throw new Error(`The visitors left before the end (${endedWith(exitCode)}). ${lastWords(tail)}`.trim());
  }
  return result;
}

/** Many visitors at once, each asking for one page after the other, spread evenly over the copies. */
export const visitAll = (
  deps: AppDeps,
  ctx: ActionContext,
  folder: TestFolder,
  input: Omit<LoadInput, "mode" | "startMs">,
  network: readonly string[],
): Promise<LoadResult> =>
  play(
    deps,
    ctx,
    folder,
    { ...input, mode: "load", startMs: START_MS },
    network,
    2 * START_MS + input.warmMs + input.seconds * SECOND_MS + AROUND_MS,
    loadResult,
  );

/** What the panel writes to send the visitors home, and what they write once they have seen each page. */
export const END_FILE = "end";
export const WATCHING_FILE = "watching";

const isThere = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false,
  );

export interface Watch {
  /** Once each page opened. Rejects when one doesn't. */
  begun: () => Promise<void>;
  /** Sends the visitors home, and answers all they saw. */
  end: () => Promise<Answer[]>;
}

/** A few visitors who open the site's pages through its proxy, at their ease until `end` is called. */
export function watchSite(
  deps: AppDeps,
  ctx: ActionContext,
  folder: TestFolder,
  input: Omit<WatchInput, "mode" | "startMs" | "endFile">,
  network: readonly string[],
): Watch {
  const answers = play(
    deps,
    ctx,
    folder,
    { ...input, mode: "watch", startMs: START_MS, endFile: `/input/${END_FILE}` },
    network,
    START_MS + input.maxMs + AROUND_MS,
    watchResult,
  ).then((result) => result.answers);
  // Whoever calls `begun` or `end` hears of it. Until then, it is nobody's.
  let isOver = false;
  const over = () => {
    isOver = true;
  };
  answers.then(over, over);
  return {
    begun: async () => {
      while (!(await isThere(join(folder.output, WATCHING_FILE)))) {
        if (isOver) {
          await answers;
          return;
        }
        await sleep(50, undefined, { signal: ctx.signal });
      }
    },
    end: async () => {
      await writeFile(join(folder.input, END_FILE), "");
      return answers;
    },
  };
}

/** How many of each there were, the most frequent first. */
export function countFailures(answers: readonly Answer[]): LoadFailure[] {
  const counts = new Map<string, number>();
  for (const { isGood, what } of answers) {
    if (!isGood) {
      counts.set(what, (counts.get(what) ?? 0) + 1);
    }
  }
  return z
    .array(loadFailure)
    .parse(
      [...counts].map(([what, count]) => ({ what, count })).sort((one, other) => other.count - one.count),
    );
}
