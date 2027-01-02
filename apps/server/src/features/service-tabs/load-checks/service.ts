import {
  type AskedLoad,
  type LoadCheck,
  type LoadCheckRequest,
  type LoadFindings,
  type LoadNote,
  type LoadStep,
  type LoadStop,
  type LoadUnavailable,
  MAX_LOAD_PATHS,
  type ServiceLoadChecks,
} from "@opsifier/contract";
import type { ActionContext, ActionRow } from "../../../core/actions";
import type { AppDeps } from "../../../core/context";
import { conflict, notFound } from "../../../core/errors";
import { isBoxRecord } from "../../box/service";
import { environmentOf } from "../../pipeline/known";
import { emulatorsOf } from "../../processors/emulators";
import { imageMadeFor } from "../../processors/program";
import { capacityGateState, isEphemeral } from "../../project-expiry/capacity";
import { readProtection } from "../../server-purpose/repo";
import { projectProxyNetworkName, qualifiedName } from "../../services/compile";
import { databaseFolder } from "../../services/compile/database-folder";
import { currentReplicas } from "../../services/lifecycle";
import { inspectOwnedService } from "../../services/ownership";
import { findService, type ServiceRecord } from "../../services/repo";
import { requireService, type ServiceTarget } from "../../services/service";
import { mainDomain } from "../domains/repo";
import { listDomainRows } from "../domains/service";
import { testLane, withTestFolder } from "../site-tests/container";
import { readSettings } from "../site-tests/repo";
import {
  gateCookies,
  isDeployed,
  isLocked,
  routeToSite,
  type Site,
  siteOf,
  sitePassword,
} from "../site-tests/site";
import { measureStep, setCopies, stopStep, waitForCopies } from "./measure";
import {
  findLoadCheck,
  insertLoadCheck,
  listLoadChecks,
  listUnfinished,
  toLoadCheck,
  updateLoadCheck,
} from "./repo";
import { type Visited, visitAll, watchSite } from "./visitors";

export const LOAD_ACTION_TYPE = "service.load-check";

const SECOND_MS = 1000;
/** New programs are slow at first, and a visitor of a site that has been up for a while never sees it. */
const WARM_MS = 5 * SECOND_MS;
/** Those who watch a copy end are few and at their ease: what they see is its end, and not the load. */
const WATCHERS = { visitors: 4, pauseMs: 200, maxMs: 180 * SECOND_MS };
/** Fewer good answers than this, and one of them decides of the slowest in a hundred. */
const ENOUGH_ANSWERS = 200;
const FULL_PERCENT = 90;
const ASKER_FULL = 0.9;
/** What a copy may take more under load than it has now, and what has to stay free on the server. */
const GROWTH = 1.5;
const KEPT_FREE = 0.1;

const NOTHING: LoadFindings = { paths: [], steps: [], stops: [], notes: [] };

const labelOf = ({ projectName, serviceName }: ServiceTarget): string => `${projectName}/${serviceName}`;

function unavailableFor(deps: AppDeps, target: ServiceTarget, record: ServiceRecord): LoadUnavailable | null {
  const { spec } = record;
  const isApp = [spec.compose, spec.database, spec.registry, spec.mailbox].every((kind) => kind === null);
  if (!isApp || isBoxRecord(record) || databaseFolder(spec) !== null) {
    return "not_supported";
  }
  // Where people depend on a service, or on another one of its server, nobody makes it work this hard.
  const isServerInProduction =
    readProtection(deps.db).purpose === "production" && !isEphemeral(deps, target.projectName);
  if (isServerInProduction || environmentOf(deps, target.projectName, record.id) === "production") {
    return "in_production";
  }
  if (!isDeployed(record)) {
    return "not_deployed";
  }
  if (spec.stopped) {
    return "not_running";
  }
  if (siteOf(deps, target) === null) {
    return "no_domain";
  }
  return isLocked(deps, target) ? "locked" : null;
}

const REFUSALS: Record<LoadUnavailable, readonly [code: string, message: string]> = {
  not_supported: ["load_not_supported", "Only an app that shows pages can be measured."],
  not_deployed: ["service_not_deployed", "Deploy this service first: what runs is what is measured."],
  not_running: ["service_not_running", "Start this service first: what runs is what is measured."],
  no_domain: ["no_domain", "This service has no domain: there is no page to open. Give it one first."],
  locked: [
    "site_locked",
    "Every site of this server is locked: nobody has a password for them yet. Choose what the server is for, or add a user, in its settings.",
  ],
  in_production: [
    "in_production",
    "People depend on this service, or on its server. Copy its project with a date to go, and measure the copy.",
  ],
};

function refuse(reason: LoadUnavailable | null): void {
  if (reason !== null) {
    throw conflict(...REFUSALS[reason]);
  }
}

const hasFixedPort = ({ spec }: ServiceRecord): boolean => spec.ports.length > 0;

function refuseCopies(record: ServiceRecord, copies: readonly number[]): void {
  if (hasFixedPort(record) && copies.some((count) => count > 1)) {
    throw conflict(
      "fixed_port",
      "This service has a port of its server, which one copy alone can hold. Take the port away, or measure one copy.",
    );
  }
}

export function readLoadChecks(deps: AppDeps, target: ServiceTarget): ServiceLoadChecks {
  const record = requireService(deps, target);
  const { deploy, resources } = record.spec;
  return {
    unavailable: unavailableFor(deps, target, record),
    fixedPort: hasFixedPort(record),
    copies: deploy.replicas,
    limits: { cpus: resources.cpuLimit || null, memoryMb: resources.memoryLimit || null },
    paths: readSettings(deps.db, target).paths,
    checks: listLoadChecks(deps.db, target).map(toLoadCheck),
  };
}

export function readLoadCheck(deps: AppDeps, target: ServiceTarget, id: string): LoadCheck {
  requireService(deps, target);
  const row = findLoadCheck(deps.db, target, id);
  if (row === undefined) {
    throw notFound("This measure does not exist, or is no longer kept.");
  }
  return toLoadCheck(row);
}

const withoutEnd = (path: string): string => path.replace(/\/+$/, "");

/** How the proxy asks the service for a page of its main domain. */
function visitedOf(deps: AppDeps, target: ServiceTarget, site: Site): Visited {
  const domain = mainDomain(listDomainRows(deps.db, target).filter(({ wildcard }) => !wildcard));
  if (domain === undefined) {
    throw new Error("This service no longer has a domain.");
  }
  return {
    origin: site.origin,
    service: qualifiedName(target.projectName, target.serviceName),
    port: domain.port,
    protocol: domain.destinationProtocol,
    strip: domain.stripPath ? withoutEnd(domain.path) : "",
    prefix: withoutEnd(domain.destinationPath),
  };
}

const megabytes = (bytes: number): string => `${Math.round(bytes / 1024 ** 2)} MB`;

/** More copies than now take more memory, which the rest of the server must not lack. */
async function assertRoomFor(deps: AppDeps, target: ServiceTarget, more: number): Promise<void> {
  const used = capacityGateState(deps).readings.memoryPercent;
  if (more <= 0 || used === null) {
    return;
  }
  const [stats, { memoryBytes }] = await Promise.all([
    deps.docker.serviceStats(qualifiedName(target.projectName, target.serviceName)),
    deps.docker.engineInfo(),
  ]);
  const one = Math.max(0, ...stats.map(({ memoryUsedBytes }) => memoryUsedBytes ?? 0));
  const needed = one * GROWTH * more;
  const free = memoryBytes * (1 - used / 100 - KEPT_FREE);
  if (needed > free) {
    throw new Error(
      `${more} more ${more === 1 ? "copy" : "copies"} could take ${megabytes(needed)} of memory, and this server has ${megabytes(Math.max(0, free))} to lend. Nothing was changed.`,
    );
  }
}

async function isEmulated(deps: AppDeps, image: string, signal: AbortSignal): Promise<boolean> {
  const [madeFor, own] = await Promise.all([
    imageMadeFor(deps, image, signal).catch(() => null),
    emulatorsOf(deps).own(),
  ]);
  return madeFor !== null && madeFor !== own;
}

const countOf = (copies: number): string => `${copies} ${copies === 1 ? "copy" : "copies"}`;
const ms = (value: number | null): string => (value === null ? "none" : `${Math.round(value)} ms`);
const seconds = (value: number): string => `${Math.round(value / 100) / 10} s`;
const failuresOf = ({ failed, failures }: Pick<LoadStep, "failed" | "failures">): string =>
  failed === 0
    ? "None failed."
    : `${failed} failed (${failures.map(({ what, count }) => `${what}: ${count}`).join(", ")}).`;

const unknownMemoryOf = ({ ended, memoryBytes }: LoadStep): string =>
  memoryBytes === null ? `, so nobody knows how much memory ${ended === 1 ? "it" : "they"} came to hold` : "";

function describeStep(step: LoadStep): string {
  return [
    `${countOf(step.copies)}: ${step.perSecond} pages a second.`,
    `Half came within ${ms(step.p50Ms)}, 95 in 100 within ${ms(step.p95Ms)}, 99 in 100 within ${ms(step.p99Ms)}.`,
    failuresOf(step),
    ...(step.ended > 0 ? [`${countOf(step.ended)} ended meanwhile${unknownMemoryOf(step)}.`] : []),
    ...(step.memoryBytes === null ? [] : [`At most ${megabytes(step.memoryBytes)} of memory.`]),
  ].join(" ");
}

const describeStop = (stop: LoadStop): string =>
  [
    `${countOf(stop.copies)}, one of which ended: ${failuresOf(stop)}`,
    stop.awayMs === 0 ? "The site never went away." : `Nobody got a page for ${seconds(stop.awayMs)}.`,
    stop.backMs === null ? "It was not back in time." : `It was back in ${seconds(stop.backMs)}.`,
  ].join(" ");

/** All of one measure, each number of copies after the other. What is found is told as it comes. */
async function measure(
  deps: AppDeps,
  ctx: ActionContext,
  target: ServiceTarget,
  asked: AskedLoad & { paths: readonly string[]; stop: boolean },
  tell: (found: LoadFindings) => void,
): Promise<void> {
  const record = requireService(deps, target);
  const site = siteOf(deps, target) as Site;
  const visited = visitedOf(deps, target, site);
  const network = [`--network=${projectProxyNetworkName(target.projectName)}`];
  const password = sitePassword(deps, record);
  const notes = new Set<LoadNote>();
  const found = { ...NOTHING, steps: [] as LoadStep[], stops: [] as LoadStop[] };
  const say = () => tell({ ...found, notes: [...notes] });

  const swarm = await inspectOwnedService(deps, target);
  const image = swarm?.spec.TaskTemplate.ContainerSpec.Image;
  if (image !== undefined && (await isEmulated(deps, image, ctx.signal))) {
    notes.add("emulated");
    ctx.log("This service isn't made for the processor of this server: read its times with care.");
  }
  if (asked.stop && password === "unknown") {
    notes.add("password-unknown");
    ctx.log("The site's password was set before the panel kept them, so no visitor can watch a copy end.");
  }

  for (const [index, copies] of asked.copies.entries()) {
    ctx.phase("load-copies");
    ctx.log(`Running ${countOf(copies)}`);
    await setCopies(deps, target, copies);
    await waitForCopies(deps, ctx, target, copies);

    ctx.phase("load-visit");
    ctx.log(`${asked.visitors} visitors for ${asked.seconds} seconds`);
    const { step, result } = await measureStep(deps, target, copies, () =>
      withTestFolder(deps, (folder) =>
        visitAll(
          deps,
          ctx,
          folder,
          {
            ...visited,
            paths: asked.paths,
            copies,
            visitors: asked.visitors,
            seconds: asked.seconds,
            uncached: asked.uncached,
            warmMs: WARM_MS,
          },
          network,
        ),
      ),
    );
    found.paths = result.paths;
    found.steps.push(step);
    if (step.requests - step.failed < ENOUGH_ANSWERS) {
      notes.add("few-answers");
    }
    if ((step.serverPercent ?? 0) >= FULL_PERCENT) {
      notes.add("server-full");
    }
    if ((result.askerBusy ?? 0) >= ASKER_FULL) {
      notes.add("asker-full");
    }
    ctx.log(describeStep(step));
    say();

    if (asked.stop && password !== "unknown" && asked.copies.lastIndexOf(copies) === index) {
      if (step.ended > 0) {
        await waitForCopies(deps, ctx, target, copies);
      }
      ctx.phase("load-stop");
      ctx.log("Ending a copy at once, while four visitors open the site through its proxy");
      const route = await routeToSite(deps, target, site);
      const stop = await withTestFolder(deps, (folder) =>
        stopStep(
          deps,
          ctx,
          target,
          copies,
          watchSite(
            deps,
            ctx,
            folder,
            {
              ...WATCHERS,
              origin: site.origin,
              copies,
              address: route.proxy,
              cookies: gateCookies(deps, site),
              credentials: password,
              paths: found.paths,
            },
            route.network,
          ),
        ),
      );
      found.stops.push(stop);
      ctx.log(describeStop(stop));
      say();
    }
  }
}

/** One measure from its turn to its end, which is also when as many copies run as before, however it ends. */
async function conduct(
  deps: AppDeps,
  ctx: ActionContext,
  target: ServiceTarget,
  { paths: named, visitors, seconds: lasting, copies, uncached, stop }: LoadCheckRequest,
): Promise<void> {
  // All of it may have changed while this waited for its turn.
  const record = requireService(deps, target);
  refuse(unavailableFor(deps, target, record));
  refuseCopies(record, copies);
  const swarm = await inspectOwnedService(deps, target);
  const copiesBefore = swarm === null ? 0 : currentReplicas(swarm.spec);
  if (copiesBefore === 0) {
    refuse("not_running");
  }
  await assertRoomFor(deps, target, Math.max(...copies) - copiesBefore);

  const asked: AskedLoad = { visitors, seconds: lasting, copies, uncached };
  const startedAt = deps.now();
  insertLoadCheck(deps.db, {
    id: ctx.id,
    projectName: target.projectName,
    serviceName: target.serviceName,
    status: "running",
    copiesBefore,
    asked,
    found: NOTHING,
    simulated: deps.tools.kind === "fake",
    startedAt: new Date(startedAt),
    durationMs: 0,
  });
  const lasted = () => ({ durationMs: Math.max(0, deps.now() - startedAt) });
  const paths = named ?? readSettings(deps.db, target).paths.slice(0, MAX_LOAD_PATHS);
  try {
    await measure(deps, ctx, target, { ...asked, paths, stop }, (found) =>
      updateLoadCheck(deps.db, ctx.id, { found, ...lasted() }),
    );
  } catch (error) {
    await putBack(deps, target, copiesBefore, ctx.log);
    updateLoadCheck(deps.db, ctx.id, { status: "failed", ...lasted() });
    throw error;
  }
  await putBack(deps, target, copiesBefore, ctx.log);
  updateLoadCheck(deps.db, ctx.id, { status: "done", ...lasted() });
  await waitForCopies(deps, ctx, target, copiesBefore);
}

async function putBack(
  deps: AppDeps,
  target: ServiceTarget,
  copies: number,
  log: (line: string) => void,
): Promise<void> {
  log(`Going back to ${countOf(copies)}`);
  await setCopies(deps, target, copies);
}

/** Queues a measure, for who typed the service's name: its copies end, and its server works hard. */
export function startLoadCheck(
  deps: AppDeps,
  target: ServiceTarget,
  request: LoadCheckRequest,
  actorEmail: string | undefined,
): ActionRow {
  const record = requireService(deps, target);
  refuse(unavailableFor(deps, target, record));
  refuseCopies(record, request.copies);
  if (request.confirm !== target.serviceName) {
    throw conflict("confirmation_mismatch", "Type the service's exact name to confirm.", {
      confirm: "Does not match the service's name",
    });
  }
  return deps.actions.enqueue({
    type: LOAD_ACTION_TYPE,
    title: `Measure ${labelOf(target)} under load`,
    ...target,
    actorEmail,
    run: (ctx) =>
      testLane(deps).run(
        ctx.signal,
        () => ctx.log("Waiting for the tests of another service to finish."),
        () => conduct(deps, ctx, target, request),
      ),
  });
}

/** After a panel that stopped in the middle of a measure: as many copies run again as before it. */
export async function finishInterrupted(deps: AppDeps): Promise<void> {
  for (const { id, projectName, serviceName, copiesBefore } of listUnfinished(deps.db)) {
    const target = { projectName, serviceName };
    try {
      // One that was stopped or removed from Docker since keeps what was decided then.
      if (
        findService(deps.db, projectName, serviceName)?.spec.stopped === false &&
        (await inspectOwnedService(deps, target)) !== null
      ) {
        await setCopies(deps, target, copiesBefore);
      }
      updateLoadCheck(deps.db, id, { status: "failed" });
    } catch (error) {
      // Left as it is, for the next start to try again.
      deps.logger.warn(
        { err: error, service: labelOf(target) },
        "Could not put back the copies a measure had changed",
      );
    }
  }
}
