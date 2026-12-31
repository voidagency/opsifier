import { setTimeout as sleep } from "node:timers/promises";
import type { ActionContext } from "../../../core/actions";
import { runAs } from "../../../core/actions/source";
import type { AppDeps } from "../../../core/context";
import { generatePassword } from "../../databases/service";
import { directVisitorsOf } from "../../direct-visitors/visitors";
import { LinkError } from "../../nodes/client";
import { nodesOf } from "../../nodes/manager";
import { findNode } from "../../nodes/repo";
import { giveUpProduction, keepProduction } from "../../pipeline/known";
import { isUnderWay } from "../../project-move/repo";
import { formatSize } from "../../server/disk";
import { TRY_USER } from "../../services/compile/registry";
import { listSiteRelays } from "../../site-relay/repo";
import { hashPassword } from "../accesses";
import { registryKeeperOf } from "../projects/keeper";
import { knownRegistries } from "../projects/known";
import type { StoredAddress } from "../spec";
import { keyOfVersion } from "./compare";
import type { CopyKeeper } from "./keeper";
import { changePairs, readPairs } from "./pairs";
import { passAddresses } from "./passing";
import { askOf, callOn, isReady, type Listed, listedAt, lookAround } from "./servers";
import { askAddress } from "./source";
import {
  dropSwitch,
  findSwitch,
  listSwitches,
  type StoredSwitch,
  type SwitchParty,
  saveSwitch,
} from "./switches";
import type { Sample } from "./wire";

export const REGISTRY_SWITCH_ACTION = "registry.switch";

/** For as long nobody pushes to the one that is replaced, unless this panel lets them in again before. */
const HELD_SECONDS = 15 * 60;
/** Only what was pushed while the copy was brought up to date is left then: far less than that takes. */
const LAST_MS = 10 * 60_000;
const CHECKED_MS = 60_000;
/** Settings a registry does not go by at once are asked for as many times. */
const TRIES = 3;
/** A server that goes at the very last moment is waited for as long before the other one keeps its place. */
const PATIENCE_MS = 60_000;
const PATIENCE_AFTER_RESTART_MS = 2 * 60_000;
const ASKED_IN_STEPS = 2;
/** The log of an Action names as many tags. */
const NAMED = 10;

const nameOf = ({ project, service }: SwitchParty): string => `${project}/${service}`;

const countOf = (versions: number): string => `${versions} ${versions === 1 ? "version" : "versions"}`;

/** Which steps come before which. A step is never gone back to: what was done of it may have to be undone. */
const ORDER: Record<StoredSwitch["step"], number> = {
  fill: 0,
  hold: 1,
  pass: 2,
  promote: 3,
  admit: 4,
  close: 5,
};

const change = (deps: AppDeps, id: string, by: Partial<StoredSwitch>): StoredSwitch => {
  const one = findSwitch(deps.db, id);
  if (one === undefined) {
    throw new Error("Nothing is known of this switch any more.");
  }
  const step = by.step !== undefined && ORDER[by.step] > ORDER[one.step] ? by.step : one.step;
  return saveSwitch(deps.db, new Date(deps.now()), { ...one, ...by, step });
};

const drop = (deps: AppDeps, id: string): void => {
  dropSwitch(deps.db, new Date(deps.now()), id);
  registryKeeperOf(deps).runSoon();
  // Its names are theirs to have certificates for again.
  nodesOf(deps).changed();
};

/** Has this panel read again what its nodes say of these, so that it shows none with addresses it had before. */
async function hearOf(deps: AppDeps, ...registries: Array<Listed | null>): Promise<void> {
  const servers = new Set(registries.flatMap((one) => (one?.server == null ? [] : [one.server])));
  await Promise.all(
    [...servers]
      .filter((server) => isReady(deps, server))
      .map((server) =>
        nodesOf(deps)
          .find(server)
          ?.refresh()
          .catch(() => {}),
      ),
  );
}

/** Hands what copied one registry on to another, which copied it as well, and has the first copy that one. */
function changePlaces(pairs: Map<string, string>, from: string, to: string): void {
  for (const [copy, original] of pairs) {
    if (original === from) {
      pairs.set(copy, to);
    }
  }
  pairs.delete(to);
  pairs.set(from, to);
}

/**
 * Makes the one without the place a copy of the one that has it, and forgets about the switch. False when its
 * server has to come back first.
 */
async function close(deps: AppDeps, id: string): Promise<boolean> {
  const one = findSwitch(deps.db, id);
  if (one === undefined) {
    return true;
  }
  const [last, first] = one.loser === "from" ? [one.from, one.to] : [one.to, one.from];
  const loser = listedAt(deps, last.id);
  if (loser === null) {
    drop(deps, id);
    return true;
  }
  if (!isReady(deps, loser.server)) {
    return false;
  }
  // Another copy may have taken the place of that one since.
  const original = readPairs(deps.db).get(loser.id) ?? first.id;
  const winner = listedAt(deps, original);
  await callOn(deps, loser.server, "demote", {
    id: loser.id,
    original:
      winner === null
        ? { ...first, id: original }
        : { id: original, project: winner.target.projectName, service: winner.target.serviceName },
  });
  await hearOf(deps, loser, winner);
  drop(deps, id);
  return true;
}

/**
 * Puts everything back as it was before a copy was to take the place of its original. False when that one's
 * server has to come back first: until then, the copy goes on giving out what it has. With `isForced`, only
 * what can be done without it is.
 */
async function putBack(deps: AppDeps, id: string, isForced = false): Promise<boolean> {
  const one = findSwitch(deps.db, id);
  if (one === undefined) {
    return true;
  }
  const [from, to] = [listedAt(deps, one.from.id), listedAt(deps, one.to.id)];
  if (one.step === "fill") {
    drop(deps, id);
    return true;
  }
  if (from !== null) {
    const isNeeded = !one.isLost || from.server === to?.server;
    const isThere = isReady(deps, from.server);
    if (isNeeded && !isThere && !isForced) {
      return false;
    }
    if (one.step === "pass") {
      await passAddresses(deps, one.addresses, { to: from, from: to, isBack: true });
    }
    if (!one.isLost && isThere) {
      await callOn(deps, from.server, "hold", { id: from.id, seconds: 0 });
    }
  }
  change(deps, id, { step: "close", loser: "to" });
  await close(deps, id);
  return true;
}

/** Has it written down that the place is the first's again. What leads to it is to be put back after that. */
function takeBack(deps: AppDeps, one: StoredSwitch): void {
  const now = new Date(deps.now());
  deps.db.transaction((tx) => {
    changePairs(tx, now, (pairs) => changePlaces(pairs, one.to.id, one.from.id));
    if (one.saidBefore !== undefined) {
      giveUpProduction(tx, one.to.id, one.saidBefore);
    }
    saveSwitch(tx, now, { ...one, step: "pass", saidBefore: undefined });
  });
}

/**
 * Makes the copy the original for good, then lets people push to it. In that order: what is sent to it before
 * the panel has its word would be lost if the other one got its place back. `gone`: it was deleted since, and
 * the place is the other one's again. `away`: its server can't be reached.
 */
async function promote(deps: AppDeps, id: string): Promise<"done" | "gone" | "away"> {
  const one = findSwitch(deps.db, id);
  const to = one === undefined ? null : listedAt(deps, one.to.id);
  if (one === undefined || to === null) {
    if (one !== undefined) {
      takeBack(deps, one);
    }
    return "gone";
  }
  try {
    if (one.step === "promote") {
      await callOn(deps, to.server, "promote", { id: to.id, seconds: HELD_SECONDS });
      change(deps, id, { step: "admit" });
    }
    await callOn(deps, to.server, "hold", { id: to.id, seconds: 0 });
  } catch (error) {
    if (error instanceof LinkError || !isReady(deps, to.server)) {
      return "away";
    }
    throw error;
  }
  change(deps, id, { step: "close", loser: "from" });
  return "done";
}

/** Gives the place back to the first, when the copy's server went before it could be told that it has it. */
async function turnBack(deps: AppDeps, id: string): Promise<boolean> {
  const one = findSwitch(deps.db, id);
  if (one?.step !== "promote") {
    return false;
  }
  const around = await lookAround(deps, { known: true });
  if (around.find(one.from.id)?.answering !== true) {
    return false;
  }
  takeBack(deps, one);
  return putBack(deps, id);
}

/**
 * Leaves a switch neither of whose registries answers any more, so that another copy can take the place. Each
 * of the two becomes a copy of that one once it is back.
 */
export async function abandon(deps: AppDeps, id: string): Promise<void> {
  const step = findSwitch(deps.db, id)?.step;
  if (step === "promote" || step === "admit") {
    change(deps, id, { step: "close", loser: "from" });
  } else {
    await putBack(deps, id, true);
  }
}

/** Has a copy take the place of its original, as one Action. */
export class Switching {
  /** The panel asks for an image on the address as itself, with a password of this moment. */
  private password = "";
  private sample: Sample | null = null;
  /** Addresses that are answered here, and that this server does not get to by their name. */
  private readonly unseen = new Set<string>();

  constructor(
    private readonly deps: AppDeps,
    private readonly keeper: CopyKeeper,
    private readonly id: string,
    private readonly ctx: ActionContext,
  ) {}

  async run(): Promise<void> {
    try {
      await this.carryOut();
    } catch (error) {
      const one = findSwitch(this.deps.db, this.id);
      if (one !== undefined && ORDER[one.step] < ORDER.promote) {
        await this.undo(one);
      }
      throw error;
    } finally {
      this.keeper.runSoon();
    }
  }

  /** All of it, one thing after the other. Whatever stops it leaves everything as it is at that moment. */
  async carryOut(): Promise<void> {
    await this.fill();
    await this.tellApart();
    await this.hold();
    await this.open();
    await this.pass();
    await this.check();
    await this.settle();
  }

  private async undo({ from, to }: StoredSwitch): Promise<void> {
    const { deps, ctx } = this;
    ctx.phase("switch-undo");
    let isBack = false;
    try {
      isBack = await putBack(deps, this.id);
    } catch (error) {
      deps.logger.warn({ err: error, registry: from.id }, "Could not put a registry back in its place");
    }
    const both = listedAt(deps, to.id) === null ? "" : `, and ${nameOf(to)} is a copy of it again`;
    ctx.log(
      isBack
        ? `${nameOf(from)} has its place as before${both}.`
        : `${nameOf(from)} gets its place back as soon as its server can be reached.`,
    );
  }

  /** The two registries where they are now. The original can be missing only if it was said to be lost. */
  private both(): StoredSwitch & { original: Listed | null; copy: Listed } {
    const one = change(this.deps, this.id, {});
    const [original, copy] = [listedAt(this.deps, one.from.id), listedAt(this.deps, one.to.id)];
    if (copy === null || (original === null && !one.isLost)) {
      throw new Error(`${nameOf(copy === null ? one.to : one.from)} is not there any more.`);
    }
    return { ...one, original, copy };
  }

  /**
   * Under some tags a copy can keep a version its original never had. Once it has the place, that is pulled.
   * It only knows which these are once it was compared with its original, as it was to be filled.
   */
  private async tellApart(): Promise<void> {
    const { from, to } = this.both();
    const around = await lookAround(this.deps, { known: true });
    const progress = around.find(to.id)?.copyOf?.progress;
    const count = progress?.onlyHereDiffering ?? 0;
    if (count > 0) {
      const named = (progress?.onlyHere ?? [])
        .filter(({ differs }) => differs)
        .slice(0, NAMED)
        .map(keyOfVersion);
      const more = count > named.length ? ` and ${count - named.length} more` : "";
      this.ctx.log(
        `Under ${named.join(", ")}${more}, ${nameOf(to)} has another version than ${nameOf(from)}. That is the one people get from now on.`,
      );
    }
  }

  /** Brings the copy up to date while everything goes on as before, for as long as that takes. */
  private async fill(): Promise<void> {
    const { from, to, original, copy, isLost } = this.both();
    if (original === null || isLost) {
      this.ctx.log(`${nameOf(from)} does not answer. ${nameOf(to)} takes its place with what it has.`);
      return;
    }
    await this.bringNamesBack(original, copy);
    this.ctx.phase("switch-copy");
    await this.complete(false);
  }

  /** Whoever goes straight to the server that is left would go on finding the old one there for a while. */
  private async bringNamesBack({ server, target }: Listed, copy: Listed): Promise<void> {
    const node = server === null || server === copy.server ? undefined : findNode(this.deps.db, server);
    if (node === undefined) {
      return;
    }
    const visitors = directVisitorsOf(this.deps);
    const names = await visitors.sentAmong(node, ({ services }) =>
      services.some(
        ({ project, service }) => project === target.projectName && service === target.serviceName,
      ),
    );
    if (names.length > 0) {
      this.ctx.phase("switch-names");
      await visitors.bringBack(node, names, null, this.ctx);
    }
  }

  /** Has the copy get everything its original has. The last time, nothing is gone by that was known before. */
  private async complete(isLast: boolean): Promise<void> {
    const { deps, ctx } = this;
    const deadline = performance.now() + (isLast ? LAST_MS : Number.POSITIVE_INFINITY);
    let said = "";
    // Before it is relied on, what the copy has is looked into once more, down to the layers.
    let thorough = !isLast;
    for (let fresh = isLast; ; fresh = false) {
      ctx.signal.throwIfAborted();
      const { from, to } = this.both();
      const around = await lookAround(deps, { known: true });
      const [original, copy] = [around.find(from.id), around.find(to.id)];
      if (original === undefined || copy === undefined) {
        throw new Error(`${nameOf(copy === undefined ? to : from)} does not answer.`);
      }
      const told = await this.keeper.bring(around, original, copy, fresh);
      if ("problem" in told) {
        throw new Error(
          told.problem === "too-many"
            ? `${nameOf(from)} has too many versions to be compared with ${nameOf(to)}. Its page says what to do about it.`
            : `${nameOf(from)} does not answer.`,
        );
      }
      const { mark } = told;
      const { complete, begun, progress } = await askOf(deps, copy.server, "settle", {
        id: copy.id,
        mark,
        thorough,
      });
      thorough &&= !begun;
      if (complete) {
        ctx.log(`${nameOf(to)} has all of it: ${countOf(progress.versions ?? 0)}.`);
        return;
      }
      if (progress.problem !== null) {
        throw new Error(
          `${nameOf(to)} can't be brought up to date (${progress.problem}). Its page says what to do about it.`,
        );
      }
      const { versions, bytes } = progress.missing ?? { versions: 0, bytes: 0 };
      const line = `${countOf(versions)} left to copy, ${formatSize(bytes)}.`;
      if (versions > 0 && line !== said) {
        ctx.log(line);
        said = line;
      }
      if (performance.now() >= deadline) {
        throw new Error("The last versions took too long to copy, and nobody could push meanwhile.");
      }
    }
  }

  private async holdBack({ id, server }: Listed): Promise<void> {
    for (let tries = 1; ; tries += 1) {
      const { applied } = await askOf(this.deps, server, "hold", { id, seconds: HELD_SECONDS });
      if (applied) {
        return;
      }
      if (tries >= TRIES) {
        throw new Error("The registry does not go by its settings, so pushes to it can't be held back.");
      }
      this.ctx.signal.throwIfAborted();
    }
  }

  /** From here on nobody pushes to the original. What it got until then is copied. */
  private async hold(): Promise<void> {
    const { original, isLost, from } = this.both();
    change(this.deps, this.id, { step: "hold" });
    if (original === null || isLost) {
      return;
    }
    this.ctx.phase("switch-last");
    this.ctx.log(`Nobody can push to ${nameOf(from)} for a moment. What it has can be pulled all along.`);
    await this.holdBack(original);
    await this.complete(true);
  }

  /** The copy lets in whom its original does, to pull, though nothing leads to it yet. */
  private async open(): Promise<void> {
    const { deps, ctx } = this;
    this.password = generatePassword();
    const tryHash = await hashPassword(this.password);
    for (let tries = 1; ; tries += 1) {
      const { copy, from, to } = this.both();
      const { applied, addresses, sample } = await askOf(deps, copy.server, "serve", {
        id: copy.id,
        tryHash,
        services: knownRegistries(deps).find(({ id }) => id === from.id)?.password ?? null,
      });
      if (applied) {
        this.sample = sample;
        change(deps, this.id, { addresses });
        return;
      }
      if (tries >= TRIES) {
        throw new Error(`${nameOf(to)} does not go by its settings, so it can't take over yet.`);
      }
      ctx.signal.throwIfAborted();
    }
  }

  private async pass(): Promise<void> {
    const { deps, ctx } = this;
    const { addresses, original, copy, isLost, to } = this.both();
    ctx.phase("switch-pass");
    if (original !== null && !isLost) {
      await this.holdBack(original);
    }
    ctx.signal.throwIfAborted();
    change(deps, this.id, { step: "pass" });
    await passAddresses(deps, addresses, { to: copy, from: original, isBack: false });
    for (const { host } of addresses) {
      ctx.log(`${host} leads to ${nameOf(to)}.`);
    }
  }

  /** Asks for an image on each address, as somebody who pulls it does. */
  private async check(): Promise<void> {
    const { deps, ctx } = this;
    ctx.phase("switch-check");
    const { addresses, to } = this.both();
    const deadline = performance.now() + Math.min(CHECKED_MS, deps.rollout.timeoutMs);
    let left = addresses;
    for (;;) {
      ctx.signal.throwIfAborted();
      const answers = await Promise.all(left.map((address) => this.isThere(address)));
      left = left.filter((_, index) => answers[index] !== true);
      if (left.length === 0) {
        break;
      }
      if (performance.now() >= deadline) {
        const hosts = left.map(({ host }) => host).join(", ");
        throw new Error(`${nameOf(to)} does not answer on ${hosts}.`);
      }
      await sleep(deps.rollout.pollMs * ASKED_IN_STEPS, undefined, { signal: ctx.signal });
    }
    if (addresses.length === 0) {
      ctx.log(`It had no address, so ${nameOf(to)} has none either. Give it one on its Domains tab.`);
    }
    for (const host of this.unseen) {
      ctx.log(
        `${host} answers on this panel's server, and can't be seen to by its name. If it leads to another server, change it in your DNS.`,
      );
    }
  }

  private async isThere({ host, https }: StoredAddress): Promise<boolean> {
    const { deps, sample } = this;
    const { copy, isLost } = this.both();
    const question = {
      host,
      https,
      method: sample === null ? ("GET" as const) : ("HEAD" as const),
      path: sample === null ? "/v2/" : `/v2/${sample.image}/manifests/${sample.tag}`,
      as: { user: TRY_USER, password: this.password },
    };
    const isIt = (answer: Awaited<ReturnType<typeof askAddress>>): boolean =>
      answer?.status === 200 && (sample === null || answer.digest === sample.digest);
    const byName = await askAddress(deps, question);
    if (isIt(byName)) {
      this.unseen.delete(host);
      return true;
    }
    // Many a server does not get to itself by its public address. The name of one that is lost may still
    // lead to where that was.
    const comesByHere =
      copy.server === null ||
      listSiteRelays(deps.db).some((row) => row.host === host && row.serviceId === copy.id);
    if ((byName !== null && !isLost) || !comesByHere) {
      return false;
    }
    this.unseen.add(host);
    return isIt(await askAddress(deps, { ...question, here: true }));
  }

  /** From here on it is done, whatever comes: a server that goes away now is seen to once it is back. */
  private async settle(): Promise<void> {
    const { deps, ctx } = this;
    ctx.signal.throwIfAborted();
    ctx.commit();
    ctx.phase("switch-close");
    const one = change(deps, this.id, {});
    const now = new Date(deps.now());
    deps.db.transaction((tx) => {
      const saidBefore = keepProduction(
        tx,
        one.from.id,
        { serviceId: one.to.id, projectName: one.to.project },
        now,
      );
      saveSwitch(tx, now, { ...one, step: "promote", saidBefore });
      changePairs(tx, now, (pairs) => changePlaces(pairs, one.from.id, one.to.id));
    });
    const deadline = performance.now() + Math.min(PATIENCE_MS, deps.rollout.timeoutMs);
    for (;;) {
      const outcome = await promote(deps, this.id);
      if (outcome === "gone") {
        throw new Error(`${nameOf(one.to)} is not there any more.`);
      }
      if (outcome === "done") {
        break;
      }
      if (performance.now() >= deadline) {
        const isBack = await turnBack(deps, this.id);
        throw new Error(
          isBack
            ? `The server of ${nameOf(one.to)} went away at the last moment. ${nameOf(one.from)} has its place as before.`
            : `The server of ${nameOf(one.to)} went away at the last moment. This is finished as soon as it is back.`,
        );
      }
      await sleep(deps.rollout.pollMs * ASKED_IN_STEPS);
    }
    // Nobody who deploys next should have to wait for a server to hear of it.
    await registryKeeperOf(deps).tellAll();
    ctx.log(`${nameOf(one.to)} is the original now, with the accesses and the clean-up rules there were.`);
    ctx.log(
      (await close(deps, this.id))
        ? `${nameOf(one.from)} is a copy of it.`
        : `${nameOf(one.from)} becomes a copy of it as soon as its server can be reached.`,
    );
  }
}

/** Since when each switch waits for the server of a copy that has its place already. */
export type Waits = Map<string, number>;

async function takeUp(deps: AppDeps, id: string, waits: Waits): Promise<void> {
  const one = findSwitch(deps.db, id);
  if (one === undefined || isUnderWay(deps.db, one)) {
    return;
  }
  const [from, to] = [nameOf(one.from), nameOf(one.to)];
  const record = (title: string): void => {
    const { project: projectName, service: serviceName } = one.to;
    deps.actions.record({ type: REGISTRY_SWITCH_ACTION, title, projectName, serviceName });
  };
  if (one.step === "close") {
    const isLate = one.loser === "from" && listedAt(deps, one.from.id) !== null;
    if ((await close(deps, id)) && isLate) {
      record(`Make ${from} a copy of ${to}, which has its place`);
    }
    return;
  }
  if (ORDER[one.step] < ORDER.promote) {
    if ((await putBack(deps, id)) && one.step !== "fill") {
      record(`Put ${from} back in its place, which ${to} was cut short in taking`);
    }
    return;
  }
  const outcome = await promote(deps, id);
  if (outcome === "away") {
    const since = waits.get(id) ?? deps.now();
    waits.set(id, since);
    if (deps.now() - since >= PATIENCE_AFTER_RESTART_MS && (await turnBack(deps, id))) {
      waits.delete(id);
      record(`Put ${from} back in its place: the server of ${to} went away`);
    }
    return;
  }
  waits.delete(id);
  if (outcome === "done") {
    record(`Finish putting ${to} in the place of ${from}`);
    await close(deps, id);
  } else if (await putBack(deps, id)) {
    record(`Put ${from} back in its place: ${to} is not there any more`);
  }
}

/**
 * Sees every switch that nobody is at work on any more to its end: undone when the place was not the copy's
 * yet, and finished when it was. Each as soon as the servers it needs can be asked.
 */
export async function takeUpSwitches(deps: AppDeps, waits: Waits): Promise<void> {
  await runAs({ origin: "system" }, async () => {
    for (const { id } of listSwitches(deps.db)) {
      try {
        await takeUp(deps, id, waits);
      } catch (error) {
        deps.logger.info({ err: error, switch: id }, "A switch that was cut short is not at its end yet");
      }
    }
  });
}
