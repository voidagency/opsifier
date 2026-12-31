import { rename } from "node:fs/promises";
import { join } from "node:path";
import type { TestNote } from "@opsifier/contract";
import { testDevice } from "@opsifier/contract";
import type { ActionContext } from "../../../core/actions";
import type { AppDeps } from "../../../core/context";
import { type Listening, tellWhySilent, untilListening } from "../../services/availability";
import { findService, listServiceRecords, type ServiceRecord } from "../../services/repo";
import { proxyConfigOf, type ServiceTarget } from "../../services/service";
import { testLane, urgentLane, withTestFolder } from "../site-tests/container";
import { keepFiles } from "../site-tests/files";
import { checkPages, SETTLE_MS } from "../site-tests/pages";
import { readSettings } from "../site-tests/repo";
import { isDeployed, portOf, type Site, siteOf } from "../site-tests/site";
import type { SeenPage } from "./compare";

/** A site whose pages are opened: the service's, or that of one of its fronts. */
export interface CheckedSite {
  target: ServiceTarget;
  record: ServiceRecord;
  site: Site;
  /** Those its tests check. */
  paths: readonly string[];
  /** None of them was there at the first look: nothing says that one ever will be, and it is not waited for. */
  neverThere?: boolean;
}

/** The service's own site, then those of its fronts. A front that is gone or was never deployed has none. */
export function sitesToCheck(
  deps: Pick<AppDeps, "db">,
  target: ServiceTarget,
  fronts: readonly string[],
): CheckedSite[] {
  return [target.serviceName, ...fronts].flatMap((serviceName): CheckedSite[] => {
    const service = { projectName: target.projectName, serviceName };
    const record = findService(deps.db, service.projectName, serviceName);
    const site = siteOf(deps, service);
    return record === undefined || !isDeployed(record) || site === null
      ? []
      : [{ target: service, record, site, paths: readSettings(deps.db, service).paths }];
  });
}

/** Every address of the project's services: a page that asks one of them for something counts on its answer. */
export const hostsOf = (deps: Pick<AppDeps, "db">, project: string): Set<string> =>
  new Set(
    listServiceRecords(deps.db, project).flatMap(
      ({ name }) => siteOf(deps, { projectName: project, serviceName: name })?.hosts ?? [],
    ),
  );

/**
 * All that stands between a service's site and its visitors: its addresses, its redirects, its password, its
 * maintenance page. Somebody can change them at any time, and its pages then tell nothing of a version any more.
 */
export function accessTo(deps: AppDeps, target: ServiceTarget): string {
  const record = findService(deps.db, target.projectName, target.serviceName);
  return record === undefined ? "" : JSON.stringify(proxyConfigOf(deps, target, record.spec));
}

export interface Look {
  /**
   * How long these sites get to answer, all of them together, when something was just deployed. None when they
   * have been there all along.
   */
  settleMs: number;
  /** Where its pictures are kept, and what their names begin with. Without it, none is. */
  keepAs?: { id: string; prefix: string };
  /** Addresses to wait for before the pages of a site are opened, by its service: a proxy answered for them. */
  awaited?: ReadonlyMap<string, readonly string[]>;
}

/** Waits until something listens on one of these ports, and says what is left then of the time it was given. */
export async function leftOnceListening(
  deps: AppDeps,
  ctx: ActionContext,
  target: ServiceTarget,
  ports: readonly number[],
  givenMs: number,
): Promise<Pick<Listening, "listens"> & { leftMs: number }> {
  const { waitedMs, listens } = await untilListening(deps, target, ports, {
    signal: ctx.signal,
    patienceMs: givenMs,
    onWait: () =>
      ctx.log(
        `Nothing listens on port ${ports.join(", ")} of ${target.serviceName} yet. It has ${Math.ceil(givenMs / 1000)} s to start.`,
      ),
  });
  if (listens === false) {
    await tellWhySilent(deps, target, ports, ctx);
  }
  return { leftMs: Math.max(0, Math.round(givenMs - waitedMs)), listens };
}

/**
 * Gives sites that were just deployed the time to start, before a browser is taken for them: one that is slow to
 * start is not to keep anybody from looking at the pages of another.
 */
async function untilStarted(
  deps: AppDeps,
  ctx: ActionContext,
  sites: readonly CheckedSite[],
  settleMs: number,
): Promise<void> {
  let leftMs = settleMs;
  for (const { target, record, paths, neverThere } of sites) {
    const port = portOf(deps, target);
    // What a stack runs goes by names of its own.
    if (paths.length === 0 || neverThere === true || port === null || record.spec.compose !== null) {
      continue;
    }
    leftMs = (await leftOnceListening(deps, ctx, target, [port], leftMs)).leftMs;
  }
}

/** Opens the pages of these sites, one site after the other, and says what was seen. */
export async function lookAt(
  deps: AppDeps,
  ctx: ActionContext,
  sites: readonly CheckedSite[],
  { settleMs, keepAs, awaited }: Look,
): Promise<{ pages: SeenPage[]; notes: TestNote[] }> {
  const pages: SeenPage[] = [];
  const notes: TestNote[] = [];
  // The step under way is the deployment's to name.
  const quiet: ActionContext = { ...ctx, phase: () => {} };
  const until = performance.now() + settleMs;
  if (settleMs > 0) {
    await untilStarted(deps, ctx, sites, settleMs);
  }
  // For a program that listens before it is ready, and for the sites nobody can ask this about. It is counted for
  // all of them at once, since visitors wait meanwhile, and never leaves the browser to one of them for minutes.
  const stillGiven = () => Math.round(Math.min(SETTLE_MS, Math.max(0, until - performance.now())));
  // Once the version is in place, nobody knows yet whether it is any good: that is not to wait for a suite.
  await (settleMs === 0 ? testLane(deps) : urgentLane(deps)).run(
    ctx.signal,
    () => ctx.log("Waiting for the tests of another service to finish."),
    async () => {
      for (const [index, { target, record, site, paths, neverThere }] of sites.entries()) {
        if (paths.length === 0) {
          continue;
        }
        await withTestFolder(deps, async (folder) => {
          const { outcome } = await checkPages(
            deps,
            quiet,
            target,
            record,
            {
              site,
              paths,
              settleMs: neverThere === true ? 0 : stillGiven(),
              awaited: awaited?.get(target.serviceName),
            },
            folder,
          );
          ctx.signal.throwIfAborted();
          const kept: string[] = [];
          for (const { title, project, status, durationMs, pictures, page, problems } of outcome.findings
            .tests) {
            const picture = pictures[0]?.file;
            const name =
              picture === undefined || keepAs === undefined ? null : `${keepAs.prefix}-${index}-${picture}`;
            if (picture !== undefined && name !== null) {
              await rename(join(folder.output, picture), join(folder.output, name));
              kept.push(name);
            }
            pages.push({
              service: target.serviceName,
              path: title,
              device: testDevice.parse(project),
              view: {
                status: status === "passed" ? "passed" : "failed",
                httpStatus: page?.httpStatus ?? null,
                url: page?.url ?? null,
                title: page?.title ?? null,
                words: page?.words ?? null,
                fingerprint: page?.fingerprint ?? null,
                durationMs,
                picture: name,
                problems,
              },
            });
          }
          if (keepAs !== undefined) {
            await keepFiles(deps, keepAs.id, folder.output, kept);
          }
          notes.push(...outcome.findings.notes);
          for (const error of outcome.findings.errors) {
            ctx.log(error);
          }
        });
      }
    },
  );
  return { pages, notes };
}
