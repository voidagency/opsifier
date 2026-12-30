import { writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { isProtectedPurpose, type NodeSystem } from "@opsifier/contract";
import { asc, desc, gt, inArray } from "drizzle-orm";
import type { Context, MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { z } from "zod";
import type { ActionRow } from "../../core/actions";
import type { ApiApp, AppDeps, AppEnv } from "../../core/context";
import { actions } from "../../core/db/schema";
import { AppError, conflict, notFound } from "../../core/errors";
import { ACTOR_HEADER, cameOverLink, keysFile, readActor } from "../../core/link";
import {
  EVENTS_BEAT_MS,
  engineRelease,
  expiryRemoval,
  LINK_PREFIX,
  type LinkAction,
  type LinkEvent,
  type LinkInfo,
  type LinkService,
  linkCertificatesAsked,
  linkCertificatesGiven,
  linkCertificatesWanted,
  linkState,
  MAX_OPEN_ACTIONS,
  reachedAt,
  SEQ_HEADER,
} from "../../core/link/protocol";
import { readHealth } from "../alerts/health";
import { askAgain } from "../certificates/ask-again";
import { giveCertificates, takeCertificates } from "../certificates/hand-over";
import { withoutCertificate } from "../domains/service";
import { panelUpdates } from "../panel-update/service";
import { endpointOf } from "../private-network/endpoint";
import { networkIdentity } from "../private-network/identity";
import { privateNetworkOf } from "../private-network/network";
import { holdNetwork } from "../private-network/repo";
import { removeHoldings } from "../project-expiry/service";
import { adoptAddress } from "../server/host";
import { readProtection } from "../server-purpose/repo";
import { routesByService } from "../service-tabs/domains/repo";
import { reachesServer } from "../services/reach";
import { listServiceRecords } from "../services/repo";
import { indexActiveActions, readLiveState, summarize } from "../services/status";
import { withBasicAuth } from "../site-relay/basic-auth";
import { relayIdentity } from "../site-relay/identity";
import { getSystemInfo } from "../system/service";
import { handBackCredentials } from "./credentials";
import { applyState, stateTakenIn } from "./state";

/** How much of what a panel missed it is told at once: as much as an engine keeps. */
const MAX_CATCH_UP = 1000;
/** What the panel decides, for every project this server has a part in. */
const MAX_STATE_BYTES = 32 * 1024 * 1024;

/** Only the panel itself asks these, never anybody through it. */
export function assertPanel(c: Context<AppEnv>): void {
  if (!cameOverLink(c) || readActor(c.req.header(ACTOR_HEADER))?.kind !== "panel") {
    throw notFound();
  }
}

const newestSeq = (deps: Pick<AppDeps, "db">): number =>
  deps.db.select({ seq: actions.seq }).from(actions).orderBy(desc(actions.seq)).limit(1).get()?.seq ?? 0;

async function describeSystem(deps: AppDeps): Promise<NodeSystem> {
  const engine = await deps.docker.engineInfo().catch(() => null);
  return {
    hostname: hostname(),
    os: engine?.operatingSystem ?? null,
    architecture: process.arch,
    cpus: engine?.cores ?? null,
    memoryBytes: engine?.memoryBytes ?? null,
    dockerVersion: engine?.version ?? null,
    serverIp: getSystemInfo(deps).serverIp,
  };
}

/** Every service of this server, as its own page would show it, with what names it from outside. */
export async function listLinkServices(deps: AppDeps): Promise<LinkService[]> {
  const live = await readLiveState(deps);
  const active = indexActiveActions(deps);
  const routes = routesByService(deps.db);
  return listServiceRecords(deps.db).flatMap((record) =>
    record.id === null
      ? []
      : [
          {
            id: record.id,
            summary: summarize(deps, record, live, active),
            deployTokenHash: record.spec.build.deployToken?.hash ?? null,
            webhookId: record.spec.build.webhook?.id ?? null,
            reachesServer: reachesServer(record),
            routes: withBasicAuth(deps, record, routes.get(`${record.projectName}/${record.name}`) ?? []),
            endpoint: endpointOf(deps.db, record),
          },
        ],
  );
}

function toLinkAction(deps: Pick<AppDeps, "actions">, stored: ActionRow): LinkAction {
  const { node: _, deployment: __, createdAt, startedAt, finishedAt, ...row } = deps.actions.current(stored);
  return {
    ...row,
    createdAt: createdAt.getTime(),
    startedAt: startedAt?.getTime() ?? null,
    finishedAt: finishedAt?.getTime() ?? null,
  };
}

/** This server's activity as it happens, after what the panel says it has not seen the end of. */
function followActions(deps: AppDeps, after: number, open: readonly string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let stop = () => {};
  return new ReadableStream({
    start(controller) {
      const send = (event: LinkEvent) => controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
      const sendRow = (row: ActionRow) => send({ t: "action", action: toLinkAction(deps, row) });
      const beat = () => send({ t: "beat", seq: newestSeq(deps) });

      const unfinished =
        open.length === 0
          ? []
          : deps.db
              .select()
              .from(actions)
              .where(inArray(actions.id, [...open]))
              .orderBy(asc(actions.seq))
              .all()
              .filter((row) => row.seq <= after);
      const missed = deps.db
        .select()
        .from(actions)
        .where(gt(actions.seq, after))
        .orderBy(desc(actions.seq))
        .limit(MAX_CATCH_UP)
        .all()
        .reverse();
      // Nothing waits between reading these and listening, so nothing falls in between.
      const unsubscribe = deps.actions.onAnnounced(sendRow);
      for (const row of [...unfinished, ...missed]) {
        sendRow(row);
      }
      beat();
      const timer = setInterval(beat, EVENTS_BEAT_MS);
      timer.unref();
      stop = () => {
        clearInterval(timer);
        unsubscribe();
        streamsOf(deps).delete(end);
      };
      const end = () => {
        stop();
        controller.close();
      };
      streamsOf(deps).add(end);
    },
    cancel: () => stop(),
  });
}

/** Streams under way, for a shutdown to end: a server waits for its open answers before it closes. */
const streams = new WeakMap<AppDeps, Set<() => void>>();

function streamsOf(deps: AppDeps): Set<() => void> {
  const known = streams.get(deps) ?? new Set();
  streams.set(deps, known);
  return known;
}

export function endStreams(deps: AppDeps): void {
  for (const end of [...streamsOf(deps)]) {
    end();
  }
}

export async function readBody<T>(c: Context<AppEnv>, schema: z.ZodType<T>): Promise<T> {
  const parsed = schema.safeParse(await c.req.json().catch(() => undefined));
  if (!parsed.success) {
    throw new AppError(400, "validation_failed", "This engine can't read what its panel sent.");
  }
  return parsed.data;
}

/** What the panel that manages this server asks of its engine, beside what it passes on for people. */
export function registerEngine(app: ApiApp, deps: AppDeps, link: { socket: string; nodeId: string }): void {
  let applying: Promise<unknown> = Promise.resolve();
  let left = false;
  // One at a time: the last one a panel sent is the one that has to stand.
  const inTurn = async (work: () => Promise<void> | void): Promise<void> => {
    const turn = applying.then(work);
    applying = turn.catch(() => {});
    await turn;
  };

  app.get(`${LINK_PREFIX}/info`, async (c) => {
    assertPanel(c);
    const info: LinkInfo = {
      node: link.nodeId,
      version: deps.config.version,
      system: await describeSystem(deps),
      state: stateTakenIn(deps),
      seq: newestSeq(deps),
      relayCertificate: relayIdentity(deps).certificate,
      networkKey: networkIdentity(deps).publicKey,
    };
    return c.json(info);
  });

  app.post(`${LINK_PREFIX}/address`, async (c) => {
    assertPanel(c);
    const { ip } = await readBody(c, reachedAt);
    await adoptAddress(deps, ip, "the address its panel reaches it at", undefined);
    return c.json(await describeSystem(deps));
  });

  app.put(`${LINK_PREFIX}/state`, bodyLimit({ maxSize: MAX_STATE_BYTES }), async (c) => {
    assertPanel(c);
    const state = await readBody(c, linkState);
    await inTurn(() => {
      // Sent before the panel let go of this server, it would bring back what has just been handed over.
      if (left) {
        throw conflict("node_left", "This server has left its panel.");
      }
      return applyState(deps, state);
    });
    return c.body(null, 204);
  });

  app.post(`${LINK_PREFIX}/leave`, async (c) => {
    assertPanel(c);
    // The way in that is open stays open until the panel closes it. There is no next one.
    writeFileSync(keysFile(link.socket), "");
    left = true;
    await inTurn(() =>
      deps.db.transaction((tx) => {
        handBackCredentials(deps, tx);
        // The others no longer know this server: nothing here has anybody to answer.
        holdNetwork(tx, null, new Date(deps.now()));
      }),
    );
    privateNetworkOf(deps).refresh();
    deps.logger.info("The panel let go of this server: its key and its credentials were taken out");
    return c.body(null, 204);
  });

  app.post(`${LINK_PREFIX}/expire`, async (c) => {
    assertPanel(c);
    return c.json(removeHoldings(deps, await readBody(c, expiryRemoval)));
  });

  app.post(`${LINK_PREFIX}/update`, async (c) => {
    assertPanel(c);
    const { by, ...release } = await readBody(c, engineRelease);
    const { id, seq } = await panelUpdates(deps).follow(release, by ?? undefined);
    return c.json({ id, seq }, 202);
  });

  app.get(`${LINK_PREFIX}/services`, async (c) => {
    assertPanel(c);
    return c.json({ services: await listLinkServices(deps) });
  });

  app.get(`${LINK_PREFIX}/network`, async (c) => {
    assertPanel(c);
    return c.json(await privateNetworkOf(deps).read());
  });

  app.post(`${LINK_PREFIX}/certificates`, async (c) => {
    assertPanel(c);
    const { hosts, ask } = await readBody(c, linkCertificatesAsked);
    const missing = await withoutCertificate(deps, hosts);
    if (ask && missing.length > 0) {
      await askAgain(deps);
    }
    return c.json({ hosts: missing });
  });

  app.post(`${LINK_PREFIX}/certificates/take`, async (c) => {
    assertPanel(c);
    const { hosts, certificates } = await readBody(c, linkCertificatesGiven);
    await takeCertificates(deps, certificates);
    return c.json({ hosts: await withoutCertificate(deps, hosts) });
  });

  app.post(`${LINK_PREFIX}/certificates/give`, async (c) => {
    assertPanel(c);
    const { hosts } = await readBody(c, linkCertificatesWanted);
    const answered = [...routesByService(deps.db).values()].flat();
    const own = new Set(answered.map(({ host, wildcard }) => `${wildcard ? "*." : ""}${host}`));
    return c.json({ certificates: await giveCertificates(deps, hosts, own) });
  });

  app.get(`${LINK_PREFIX}/gate`, (c) => {
    assertPanel(c);
    return c.json({ protected: isProtectedPurpose(readProtection(deps.db).purpose) });
  });

  app.get(`${LINK_PREFIX}/health`, async (c) => {
    assertPanel(c);
    return c.json(await readHealth(deps));
  });

  app.get(`${LINK_PREFIX}/events`, (c) => {
    assertPanel(c);
    const after = Number(c.req.query("after"));
    const open = (c.req.query("open") ?? "").split(",").filter((id) => id !== "");
    return c.body(
      followActions(deps, Number.isSafeInteger(after) ? after : 0, open.slice(0, MAX_OPEN_ACTIONS)),
      200,
      {
        "Content-Type": "application/x-ndjson",
      },
    );
  });
}

/**
 * On a node: says with each change which Action was the newest by then. The panel answers whoever asked
 * once it has that one too, so that what they look at next is never behind what they just did.
 */
export function stampActivity(deps: Pick<AppDeps, "db">): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    await next();
    if (c.req.method !== "GET" && c.req.method !== "HEAD") {
      c.header(SEQ_HEADER, String(newestSeq(deps)));
    }
  };
}
