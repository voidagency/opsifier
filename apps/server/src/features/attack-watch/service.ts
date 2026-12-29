import { setTimeout as sleep } from "node:timers/promises";
import { type Attacker, type AttackWatch as AttackWatchView, MAX_ATTACKERS } from "@opsifier/contract";
import type { ActionContext, ActionRow } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import type { DbHandle } from "../../core/db";
import { conflict } from "../../core/errors";
import { listNodeServices } from "../nodes/directory";
import { formatSize, readDockerDisk, readPanelDisk } from "../server/disk";
import { qualifiedName } from "../services/compile/names";
import { isAnyActive, listServiceIdentities } from "../services/repo";
import { knownAddresses } from "./addresses";
import { kindOf, PANEL_SITE, type SeenAlert } from "./alerts";
import { fetchEngine } from "./engine";
import { ENGINE_VERSION } from "./names";
import { listAlerts, watchedSince } from "./repo";
import { attackWatchOf } from "./watch";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const ACTION = "server.attack-watch";
/** The image and the rules, unpacked, with room to spare. */
const NEEDED_BYTES = 1024 * 1024 * 1024;
const MAX_LISTED = 5;

/** Turns the name the proxy knows a service by into the one people do. */
function siteNames(db: DbHandle): (site: string) => string {
  const names = new Map(
    [
      ...listServiceIdentities(db).map(({ projectName, name }) => ({ projectName, name })),
      ...listNodeServices(db).map(({ projectName, name }) => ({ projectName, name })),
    ].map(({ projectName, name }) => [qualifiedName(projectName, name), `${projectName}/${name}`]),
  );
  // One that is gone since keeps the name it was seen under.
  return (site) => (site === PANEL_SITE ? "panel" : (names.get(site) ?? site));
}

const different = <T>(values: readonly T[]): T[] => [...new Set(values)];

/** One line per address, from all that was seen of it. */
function attackersOf(deps: Pick<AppDeps, "db" | "now">, alerts: readonly SeenAlert[]): Attacker[] {
  const known = knownAddresses(deps);
  const siteName = siteNames(deps.db);
  const byAddress = new Map<string, SeenAlert[]>();
  for (const alert of alerts) {
    byAddress.set(alert.address, [...(byAddress.get(alert.address) ?? []), alert]);
  }
  return [...byAddress]
    .map(([address, seen]) => ({
      address,
      country: seen.findLast(({ country }) => country !== null)?.country ?? null,
      network: seen.findLast(({ network }) => network !== null)?.network ?? null,
      known: known(address),
      attacks: seen.length,
      kinds: different(seen.map(({ rule }) => kindOf(rule))),
      rules: different(seen.map(({ rule }) => rule)),
      targets: different(seen.flatMap(({ sites }) => sites)).map(siteName),
      paths: different(seen.flatMap(({ paths }) => paths)).slice(0, MAX_LISTED),
      firstAt: (seen[0] as SeenAlert).at.toISOString(),
      lastAt: (seen.at(-1) as SeenAlert).at.toISOString(),
    }))
    .sort(
      (one, other) =>
        Number(other.known !== null) - Number(one.known !== null) ||
        other.attacks - one.attacks ||
        other.lastAt.localeCompare(one.lastAt),
    );
}

export function readAttackWatch(deps: AppDeps, days: number): AttackWatchView {
  const watch = attackWatchOf(deps);
  const now = deps.now();
  const slice = days === 1 ? HOUR_MS : DAY_MS;
  const start = now - days * DAY_MS;
  const alerts = listAlerts(deps.db, new Date(start));
  const timeline = Array.from({ length: (days * DAY_MS) / slice }, (_, index) => ({
    at: new Date(start + index * slice).toISOString(),
    attacks: 0,
  }));
  for (const { at } of alerts) {
    const part = timeline[Math.min(timeline.length - 1, Math.floor((at.getTime() - start) / slice))];
    if (part !== undefined) {
      part.attacks += 1;
    }
  }
  const attackers = attackersOf(deps, alerts);
  const { lastVisitAt } = watch.visits;
  const changing = isAnyActive(deps.db, [ACTION]) ? watch.changing : null;
  return {
    ...(changing === null ? watch.read() : { state: changing, problem: null }),
    engineVersion: ENGINE_VERSION,
    since: watchedSince(deps.db)?.toISOString() ?? null,
    lastVisitAt: lastVisitAt === null ? null : new Date(lastVisitAt).toISOString(),
    addressesCanBeForged: watch.visits.canBeForged,
    days,
    attacks: alerts.length,
    addresses: attackers.length,
    knownAddresses: attackers.filter(({ known }) => known !== null).length,
    timeline,
    attackers: attackers.slice(0, MAX_ATTACKERS),
  };
}

async function assertRoom(deps: AppDeps, ctx: ActionContext): Promise<void> {
  for (const disk of [await readDockerDisk(deps, ctx.signal), await readPanelDisk(deps)]) {
    if (disk !== null && disk.freeBytes < NEEDED_BYTES) {
      throw new Error(
        `CrowdSec takes about ${formatSize(NEEDED_BYTES)} of disk, and ${formatSize(disk.freeBytes)} is free. Nothing was changed.`,
      );
    }
  }
}

const READY_WITHIN_MS = 4 * 60_000;
const LOOK_MS = 1_000;

async function start(deps: AppDeps, ctx: ActionContext): Promise<void> {
  const watch = attackWatchOf(deps);
  await assertRoom(deps, ctx);
  ctx.phase("pull");
  ctx.log(`Fetching CrowdSec ${ENGINE_VERSION}`);
  await fetchEngine(deps, ctx.signal);
  ctx.phase("rules");
  ctx.log("Starting it, and fetching its rules");
  try {
    watch.turnOn();
    const until = Date.now() + READY_WITHIN_MS;
    for (;;) {
      await watch.ensure();
      ctx.signal.throwIfAborted();
      const { state, problem } = watch.read();
      if (state === "watching") {
        break;
      }
      if (problem !== null || Date.now() > until) {
        const why = problem?.detail ?? "It did not answer in time.";
        throw new Error(
          problem?.code === "no_download"
            ? `CrowdSec's rules could not be fetched: this server has to reach cdn-hub.crowdsec.net. ${problem.detail ?? ""}`.trim()
            : `CrowdSec did not start. ${why}`,
        );
      }
      await sleep(LOOK_MS, undefined, { signal: ctx.signal });
    }
  } catch (error) {
    ctx.log("Taking it away again");
    await watch.turnOff();
    throw error;
  }
  ctx.log("Watching for attacks. Nothing is blocked.");
}

async function stop(deps: AppDeps, ctx: ActionContext): Promise<void> {
  ctx.commit();
  ctx.log("Taking CrowdSec away, with its rules and everything it saw");
  await attackWatchOf(deps).turnOff();
}

export function switchAttackWatch(
  deps: AppDeps,
  enabled: boolean,
  actorEmail: string | undefined,
): ActionRow {
  if (isAnyActive(deps.db, [ACTION])) {
    throw conflict("attack_watch_busy", "This is being changed at this moment.");
  }
  if ((watchedSince(deps.db) !== null) === enabled) {
    throw conflict(
      "attack_watch_unchanged",
      enabled ? "Attacks are already watched for." : "Attacks are not watched for.",
    );
  }
  attackWatchOf(deps).changing = enabled ? "starting" : "stopping";
  return deps.actions.enqueue({
    type: ACTION,
    title: enabled ? "Watch for attacks" : "Stop watching for attacks",
    actorEmail,
    run: (ctx) => (enabled ? start(deps, ctx) : stop(deps, ctx)),
  });
}
