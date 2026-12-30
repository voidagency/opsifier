import type { CheckedDatabase, CheckedDeployRecord, ReleaseRefusal } from "@opsifier/contract";
import type { ActionContext } from "../../../core/actions";
import type { AppDeps } from "../../../core/context";
import { findReleaseRow } from "../../releases/repo";
import { runRollback } from "../../releases/rollback";
import { openSnapshot, refusalError, refusalOf } from "../../releases/service";
import { runStart, runStop } from "../../services/lifecycle";
import { inspectOwnedService } from "../../services/ownership";
import type { ServiceRecord } from "../../services/repo";
import { requireService, type ServiceTarget } from "../../services/service";
import { putBack } from "./databases";
import { stillStopped } from "./repo";
import { isActive, isBroken, isWaiting } from "./revertible";
import { isAsleep, isUp, pause, resume } from "./sharers";

export const describeError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export interface Undoing {
  target: ServiceTarget;
  record: Pick<CheckedDeployRecord, "databases" | "previousRelease" | "internal">;
  /** The other services that work with its databases. Nothing else touches them meanwhile. */
  sharers: readonly string[];
  /** Called each time one of its databases went back, or forward again, or one of those services stopped. */
  save: () => void;
  actorEmail: string | undefined;
}

export interface Undone {
  /** The version from before runs again, with the data it had. */
  back: boolean;
  /** What stood in the way, or was left to do by hand. */
  obstacle: string | null;
}

/** Why this kept version could not run again in the place of another one, or null when it could. */
export async function whyNotAgain(
  deps: AppDeps,
  target: ServiceTarget,
  number: number | null,
): Promise<ReleaseRefusal | null> {
  const { id } = requireService(deps, target);
  const row = id === null || number === null ? undefined : findReleaseRow(deps.db, id, number);
  if (row === undefined) {
    return "not_deployed";
  }
  const swarm = await inspectOwnedService(deps, target);
  return refusalOf(deps, row, openSnapshot(deps, row), { target, activeNumber: null, swarm });
}

/** Runs the version from before, unless a deployment that failed has already put it back. */
async function bringVersionBack(
  deps: AppDeps,
  ctx: ActionContext,
  target: ServiceTarget,
  release: number,
): Promise<void> {
  const record = requireService(deps, target);
  if (!isActive(deps, record, release)) {
    await runRollback(deps, target, release, ctx);
  } else if (await isAsleep(deps, record)) {
    await runStart(deps, target, ctx);
  }
}

const nameOf = ({ databaseName, service }: CheckedDatabase): string => `${databaseName} of ${service}`;

class WayBack {
  /** What the panel could not say for certain of what runs, before any of this. */
  private readonly uncertain: string;

  constructor(
    private readonly deps: AppDeps,
    private readonly ctx: ActionContext,
    private readonly undoing: Undoing,
  ) {
    this.uncertain = JSON.stringify(this.service.runtimeUncertain);
  }

  private get service(): ServiceRecord {
    return requireService(this.deps, this.undoing.target);
  }

  private get pausing() {
    return { internal: this.undoing.record.internal, save: this.undoing.save };
  }

  /** Written before it stops and once it runs again: a try that is cut short leaves it to the next one. */
  private setStopped(stopped: boolean): void {
    const { record, save } = this.undoing;
    if (record.internal.stopped !== stopped) {
      record.internal.stopped = stopped;
      save();
    }
  }

  /** Nothing writes in the databases from here on: neither the service, nor what else works with them. */
  private async quieten(): Promise<void> {
    const { target, sharers } = this.undoing;
    if (await isUp(this.deps, this.service)) {
      this.setStopped(true);
      await runStop(this.deps, target, this.ctx);
    }
    await pause(this.deps, this.ctx, target.projectName, sharers, this.pausing);
  }

  /** What stays stopped, said to whoever has to start it. */
  private get asleep(): string {
    const { target, record } = this.undoing;
    return stillStopped(this.deps.db, target.serviceName, record.internal).join(", ");
  }

  private put(
    database: CheckedDatabase,
    backupId: string,
    { restored, onHeld }: { restored: boolean; onHeld?: (held: string) => void },
  ): Promise<void> {
    const { target, save, actorEmail } = this.undoing;
    return putBack(this.deps, this.ctx, {
      project: target.projectName,
      database,
      backupId,
      actorEmail,
      onHeld: (held) => {
        database.heldBackupIds.push(held);
        onHeld?.(held);
        save();
      },
      onBack: () => {
        database.restored = restored;
        save();
      },
    }).catch((error: unknown) => {
      throw new Error(`${nameOf(database)}: ${describeError(error)}`, { cause: error });
    });
  }

  /** The databases while nothing writes in them, then the version, which has to be able to follow them. */
  async back(): Promise<void> {
    const { target, record } = this.undoing;
    const { databases, previousRelease, internal } = record;
    if (previousRelease === null) {
      throw new Error("No version was kept from before.");
    }
    if (!isActive(this.deps, this.service, previousRelease)) {
      const refusal = await whyNotAgain(this.deps, target, previousRelease);
      if (refusal !== null) {
        throw refusalError(refusal, previousRelease);
      }
    }
    this.forgetWhatWasWrittenSince();
    const waiting = databases.filter((one) => isWaiting(this.deps, target.projectName, one));
    if (waiting.length > 0) {
      await this.quieten();
    }
    for (const database of waiting) {
      const copy = database.backupId as string;
      this.ctx.log(`Putting ${nameOf(database)} back as it was`);
      await this.put(database, copy, {
        restored: true,
        onHeld: (held) => {
          // The first one stands: a try that was cut short may have changed it before this one.
          internal.ahead[copy] ??= held;
        },
      });
    }
    await bringVersionBack(this.deps, this.ctx, target, previousRelease);
    this.setStopped(false);
  }

  /** A database that an earlier try left as it was has been written in since: what it held then is history. */
  private forgetWhatWasWrittenSince(): void {
    const { target, record } = this.undoing;
    const { databases, internal } = record;
    const changed = databases.filter(
      (database) => database.restored || isBroken(this.deps, target.projectName, database),
    );
    internal.ahead = Object.fromEntries(
      Object.entries(internal.ahead).filter(([copy]) => changed.some(({ backupId }) => backupId === copy)),
    );
  }

  resume(): Promise<string | null> {
    return resume(this.deps, this.ctx, this.pausing);
  }

  /** The databases that went back, by this try or an earlier one, hold again what they held until then. */
  private async giveBack(): Promise<void> {
    const { databases, internal } = this.undoing.record;
    const back = databases.filter(({ restored }) => restored);
    if (back.length > 0) {
      await this.quieten();
    }
    for (const database of back.reverse()) {
      const copy = database.backupId as string;
      const held = internal.ahead[copy];
      if (held === undefined) {
        throw new Error(`What ${nameOf(database)} held was not kept.`);
      }
      this.ctx.log(`Giving ${nameOf(database)} what it held a moment ago`);
      await this.put(database, held, { restored: false });
    }
  }

  /**
   * Runs what ran a moment before again, with the data it had, and says so. When it can't have that data,
   * nothing starts: a site on an empty database can offer whoever comes first to install it.
   */
  async forward(): Promise<string> {
    const { deps, ctx } = this;
    const { target, record } = this.undoing;
    try {
      await this.giveBack();
      const broken = [
        ...new Set(
          record.databases
            .filter((database) => database.backupId !== null && isBroken(deps, target.projectName, database))
            .map(({ service }) => service),
        ),
      ];
      if (broken.length > 0) {
        const names = broken.join(" and ");
        return `Nobody can tell what ${names} holds now, so nothing was started on it. Undo this deployment again to finish, or settle that restore among the backups of ${names} and start what was stopped: ${this.asleep}.`;
      }
      const { service } = this;
      const { reason } = service.runtimeUncertain ?? {};
      const known =
        reason !== "restore_failed" && JSON.stringify(service.runtimeUncertain) === this.uncertain;
      // Somebody had stopped it, and nothing of this way back did.
      const asItWas = service.spec.stopped && !record.internal.stopped;
      if (known && !asItWas) {
        if (await isAsleep(deps, service)) {
          await runStart(deps, target, ctx);
        }
        this.setStopped(false);
      }
      const now = !known
        ? "Nobody knows for certain which version Docker would start, so the panel starts none: deploy the service."
        : asItWas
          ? "It stays stopped, as it was, with the data it had."
          : "What ran a moment before runs again, with the data it had.";
      return `${now} ${(await this.resume()) ?? ""}`.trim();
    } catch (error) {
      const { asleep } = this;
      return `What ran a moment before could not be started again either: ${describeError(error)}${asleep === "" ? "" : ` Still stopped: ${asleep}.`}`;
    }
  }
}

/**
 * Puts a service back as it was before a checked deployment: its databases while nothing writes in them,
 * then the version it ran. An old version never meets new data, nor a new one old data: when some of it can't
 * go back, what already did goes forward again, and the service runs as it did a moment before.
 */
export async function undo(deps: AppDeps, ctx: ActionContext, undoing: Undoing): Promise<Undone> {
  const way = new WayBack(deps, ctx, undoing);
  try {
    await way.back();
  } catch (error) {
    const reason = describeError(error);
    ctx.log(`Could not go back: ${reason}`);
    return { back: false, obstacle: `${reason} ${await way.forward()}`.trim() };
  }
  return { back: true, obstacle: await way.resume() };
}
