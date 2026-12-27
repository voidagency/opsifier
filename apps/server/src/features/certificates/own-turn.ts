import { setTimeout as sleep } from "node:timers/promises";
import { parse as parseYaml } from "yaml";
import type { AppDeps } from "../../core/context";
import { SharedRun } from "../nodes/shared-run";
import { getCustomConfig } from "../server/proxy";
import { routesByService } from "../service-tabs/domains/repo";
import { CERT_RESOLVER } from "../services/compile/domains";
import { type Resolve, resolveHost } from "../site-relay/dns";
import { heldRelay } from "../site-relay/node-routes";
import { listSiteRelays } from "../site-relay/repo";
import { getSystemInfo } from "../system/service";
import { listHeld } from "./acme";
import { dropHanded, type HandedRow, listHanded, noteAsked, sameNames, writeHanded } from "./handed";
import { inTurn, listCertificates } from "./service";

/** Has the proxy ask for one certificate, whatever it was given for the same names. */
export const OWN_FILE = "_own-certificate.yaml";
const LOOK_EVERY_MS = 60 * 60_000;
/** The part of its life a certificate has left when this server asks for its own: a month of three. */
const LAST_PART = 1 / 3;
/** Let's Encrypt gives up for an hour on a name that failed five times. */
const ASK_AGAIN_MS = 12 * 60 * 60_000;
/** How long one is kept for a name that nothing here answers on: its service may be on its way. */
const UNUSED_MS = 7 * 24 * 60 * 60_000;
/** The same for a name whose visitors another server passes on: it may be about to lead here. */
const PASSED_ON_MS = 24 * 60 * 60_000;
/** Without a way to ask ahead, one is let go of this long before its end. The proxy then asks by itself. */
const LET_GO_MS = 5 * 24 * 60 * 60_000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether an administrator set the proxy's default certificate store, which only one file can. */
function setsDefaultStore(yaml: string): boolean {
  try {
    const config: unknown = parseYaml(yaml, { maxAliasCount: 16 });
    const tls = isRecord(config) ? config.tls : undefined;
    return isRecord(tls) && isRecord(tls.stores) && tls.stores.default !== undefined;
  } catch {
    return false;
  }
}

/**
 * Sees to the certificates another server handed to this one. The proxy asks for none for a name it was
 * given one for, so these would run out: this server asks for its own in good time, while the one it was
 * handed goes on being served, and lets go of that one once its own is there.
 */
export class OwnTurn {
  /** All of these are replaced in tests. */
  resolve: Resolve = resolveHost;
  timing = { askEveryMs: 5_000, limitMs: 3 * 60_000 };
  private readonly tending = new SharedRun(() => this.tend());
  private readonly stopping = new AbortController();
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly deps: AppDeps) {}

  boot(): void {
    this.timer = setInterval(this.lookNow, LOOK_EVERY_MS);
    this.timer.unref();
    this.lookNow();
  }

  async shutdown(): Promise<void> {
    clearInterval(this.timer);
    this.stopping.abort();
    await this.tending.idle();
  }

  private readonly lookNow = (): void => {
    this.look().catch((error: unknown) => {
      this.deps.logger.warn({ err: error }, "Could not see to the certificates another server handed over");
    });
  };

  look(): Promise<void> {
    return this.tending.run();
  }

  private async tend(): Promise<void> {
    if (listHanded(this.deps.db).length === 0) {
      return;
    }
    await this.letGo((row) => this.isUnused(row));
    await this.letGoOfReplaced();
    for (const row of listHanded(this.deps.db)) {
      if (this.stopping.signal.aborted) {
        return;
      }
      if (this.isDue(row) && (await this.leadsHere(row))) {
        await this.askFor(row);
      }
    }
  }

  /** Every name this server answers over HTTPS, its own or passed on. */
  private answered(): ReadonlySet<string> {
    const { db } = this.deps;
    return new Set(
      [...[...routesByService(db).values()].flat(), ...listSiteRelays(db)]
        .filter(({ https }) => https)
        .map(({ host, wildcard }) => `${wildcard ? "*." : ""}${host}`),
    );
  }

  /** On a node: those whose visitors all come through its panel's server, which has their certificates. */
  private passedOn(): ReadonlySet<string> {
    return new Set(
      (heldRelay(this.deps.db)?.hosts ?? [])
        .filter(({ direct }) => !direct)
        .map(({ host, wildcard }) => `${wildcard ? "*." : ""}${host}`),
    );
  }

  private isUnused(row: HandedRow): boolean {
    const now = this.deps.now();
    const { names, takenAt, notAfter } = row;
    if (notAfter.getTime() <= now) {
      return true;
    }
    const age = now - takenAt.getTime();
    const [answered, passedOn] = [this.answered(), this.passedOn()];
    return (
      (age > UNUSED_MS && !names.some((name) => answered.has(name))) ||
      (age > PASSED_ON_MS && this.isEnding(row) && names.every((name) => passedOn.has(name)))
    );
  }

  private isEnding({ notBefore, notAfter }: HandedRow): boolean {
    return notAfter.getTime() - this.deps.now() <= (notAfter.getTime() - notBefore.getTime()) * LAST_PART;
  }

  private isDue(row: HandedRow): boolean {
    return this.isEnding(row) && this.deps.now() - (row.askedAt?.getTime() ?? 0) >= ASK_AGAIN_MS;
  }

  /** Whoever certifies a name comes and looks where it leads. */
  private async leadsHere({ names }: HandedRow): Promise<boolean> {
    const { serverIp } = getSystemInfo(this.deps);
    const answers = await Promise.all(names.map((name) => this.resolve(name)));
    return serverIp !== null && answers.every((answer) => answer?.addresses.includes(serverIp) === true);
  }

  private async letGo(choose: (row: HandedRow) => boolean): Promise<void> {
    await inTurn(this.deps, async () => {
      const gone = listHanded(this.deps.db).filter(choose);
      if (gone.length > 0) {
        dropHanded(this.deps.db, gone);
        await writeHanded(this.deps);
      }
    });
  }

  /** Those the proxy has one of its own for by now, that lasts longer. */
  private async letGoOfReplaced(): Promise<void> {
    const own = await this.own();
    await this.letGo((row) =>
      own.some(({ names, end }) => end > row.notAfter.getTime() && sameNames(names, row.names)),
    );
  }

  private async own(): Promise<Array<{ names: string[]; end: number }>> {
    const held = new Set((await listHeld(this.deps)).map(({ resolver }) => resolver));
    return (await listCertificates(this.deps)).flatMap(({ resolver, domain, sans, notAfter }) =>
      held.has(resolver) && notAfter !== null
        ? [{ names: [domain, ...sans], end: Date.parse(notAfter) }]
        : [],
    );
  }

  /**
   * The proxy's default certificate is asked for whether or not it was given one for that name. So this
   * makes one certificate the default for as long as it takes to come, and takes it from there: it goes on
   * being renewed like any other of the proxy's own.
   */
  private async askFor(row: HandedRow): Promise<void> {
    const { deps } = this;
    const [main = "", ...sans] = row.names;
    const now = deps.now();
    if (setsDefaultStore(getCustomConfig(deps).yaml)) {
      if (row.notAfter.getTime() - now <= LET_GO_MS) {
        await this.letGo(({ id }) => id === row.id);
      }
      return;
    }
    noteAsked(deps.db, row, new Date(now));
    deps.logger.info({ certificate: main }, "Asking for a certificate in place of one that was handed over");
    await deps.proxy.writeOwnFile(OWN_FILE, {
      tls: {
        stores: {
          default: {
            defaultGeneratedCert: {
              resolver: CERT_RESOLVER,
              domain: { main, ...(sans.length === 0 ? {} : { sans }) },
            },
          },
        },
      },
    });
    try {
      const deadline = performance.now() + this.timing.limitMs;
      while (listHanded(deps.db).some(({ id }) => id === row.id) && performance.now() < deadline) {
        await sleep(this.timing.askEveryMs, undefined, { signal: this.stopping.signal });
        await this.letGoOfReplaced();
      }
    } catch (error) {
      if (!this.stopping.signal.aborted) {
        throw error;
      }
    } finally {
      await deps.proxy.removeOwnFile(OWN_FILE);
    }
  }
}

const turns = new WeakMap<AppDeps, OwnTurn>();

export function ownTurnOf(deps: AppDeps): OwnTurn {
  const known = turns.get(deps) ?? new OwnTurn(deps);
  turns.set(deps, known);
  return known;
}
