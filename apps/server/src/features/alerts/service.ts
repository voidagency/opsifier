import { createHash } from "node:crypto";
import type { RegistryCopyProblem } from "@opsifier/contract";
import type { AppDeps } from "../../core/context";
import { LINK_PREFIX, type LinkHealth, linkHealth } from "../../core/link/protocol";
import { heldWhileAway, watchImages } from "../images/alerts";
import { listNodeServices } from "../nodes/directory";
import { hasJoined, nodesOf } from "../nodes/manager";
import { ownServerName } from "../nodes/panel-server";
import { listNodeRows, type NodeRow } from "../nodes/repo";
import { emitEvent, type PanelEvent } from "../notifications/service";
import { readPanelDomain } from "../server/panel-host";
import { listServiceIdentities } from "../services/repo";
import { watchModels } from "../studio/model-watch";
import { AlertBook } from "./book";
import { reportDisks, type ServerDisk, type Tell, watchDisks } from "./disks";
import { busyProjects, readHealth } from "./health";
import { duration, watchOne, withNext } from "./telling";

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/** How long each thing has to last before anybody hears of it: long enough for a restart or an update. */
const LASTS_MS = {
  service: 3 * MINUTE_MS,
  proxy: 2 * MINUTE_MS,
  docker: 3 * MINUTE_MS,
  link: 5 * MINUTE_MS,
  backup: 10 * MINUTE_MS,
};

/** One that still stops this long after it was first seen to is not only waiting for what it needs. */
const GOES_ON_MS = 2 * MINUTE_MS;

/** Days before its end when a certificate is told of again: one that renews itself, and one that does not. */
const LAST_DAYS = { renewed: 3, imported: 7 };

/** How many of them one message names. */
const NAMED = 15;
const HEALTH_LIMITS = { maxBytes: 1024 * 1024, timeoutMs: 30_000 };

/** A server as this panel sees it at one moment. */
interface Watched {
  /** What everything about it is kept under. */
  key: string;
  name: string;
  /** Null when it could not be asked: what was known of it still stands. */
  health: LinkHealth | null;
  /** The services it is known to have, whatever it says itself. */
  services: Array<{ projectName: string; name: string }>;
}

/** One line of a message about several things of the same kind, and what to say when it is alone. */
interface Item {
  id: string;
  since: number;
  line: string;
  title: string;
  body: string;
}

/** The same trouble has the same name for as long as it lasts, so no channel hears of it twice. */
function eventId(kind: string, items: readonly Item[]): string {
  const about = items.map(({ id, since }) => `${id}@${since}`).join("\n");
  return `${kind}:${createHash("sha256").update(about).digest("hex").slice(0, 24)}`;
}

/** Everything of one kind that a look found, in one message. */
function tellTogether(
  tell: Tell,
  kind: string,
  name: PanelEvent["name"],
  found: readonly Item[],
  title: (count: number) => string,
): void {
  const items = [...found].sort((a, b) => a.line.localeCompare(b.line));
  const [first] = items;
  if (first === undefined) {
    return;
  }
  const more = items.length - NAMED;
  const lines = items.slice(0, NAMED).map(({ line }) => line);
  tell({
    id: eventId(kind, items),
    name,
    title: items.length === 1 ? first.title : title(items.length),
    body: items.length === 1 ? first.body : [...lines, ...(more > 0 ? [`and ${more} more`] : [])].join("\n"),
  });
}

type ServiceTrouble = NonNullable<LinkHealth["services"]>[number];

function describeService({ projectName, name, state, running, desired, said }: ServiceTrouble) {
  const service = `${projectName}/${name}`;
  const what = state === "restarting" ? "keeps restarting" : "is down";
  const count =
    state === "restarting"
      ? "It starts, stops and starts again."
      : running === 0
        ? "None of its containers runs."
        : `${running} of its ${desired} containers ${running === 1 ? "runs" : "run"}.`;
  return {
    line: `${service} ${what}${said === null ? "" : `: ${said.slice(0, 80)}`}`,
    title: `${service} ${what}`,
    body: said === null ? count : `${count}\n${said}`,
  };
}

/** An app that fails until its database is there, as after a reboot, stops many times, then runs. */
const goesOn = ({ stoppedAgoMs }: ServiceTrouble, seenForMs: number): boolean =>
  stoppedAgoMs === undefined || seenForMs - stoppedAgoMs >= GOES_ON_MS;

function watchServices(deps: AppDeps, book: AlertBook, servers: readonly Watched[], tell: Tell): void {
  const inHand = busyProjects(deps.db);
  const wrong: Item[] = [];
  const back: Item[] = [];
  for (const { key, health, services } of servers) {
    if (health === null || health.services === null) {
      continue;
    }
    const troubles = new Map(health.services.map((item) => [`${item.projectName}/${item.name}`, item]));
    for (const { projectName, name } of services) {
      const service = `${projectName}/${name}`;
      const id = `${key}/service/${service}`;
      const trouble = troubles.get(service);
      if (trouble?.state === "busy" || inHand.has(projectName)) {
        book.keep(id);
      } else if (trouble === undefined) {
        const over = book.fine(id);
        if (over !== null) {
          const lasted = duration(over.lastedMs);
          back.push({
            id,
            since: over.since,
            line: `${service}, after ${lasted}`,
            title: `${service} runs again`,
            body: `This lasted ${lasted}.`,
          });
        }
      } else if (
        trouble.state !== "off" &&
        book.wrong(id, LASTS_MS.service) &&
        goesOn(trouble, deps.now() - book.since(id))
      ) {
        const { line, title, body } = describeService(trouble);
        wrong.push({ id, since: book.since(id), line, title, body: withNext(book, id, body) });
      }
    }
  }
  tellTogether(tell, "service-down", "serviceDown", wrong, (count) => `${count} services are down`);
  tellTogether(tell, "service-back", "serviceDown", back, (count) => `${count} services run again`);
  for (const { id } of wrong) {
    book.told(id);
  }
}

/** Why a registry lacks what the one it copies has. */
const COPY_PROBLEMS: Record<RegistryCopyProblem, string> = {
  "original-silent": "The registry it copies does not answer.",
  "original-gone": "The registry it copied was deleted. This one keeps everything it has.",
  "original-empty":
    "The registry it copies has no image left. Nothing was taken away from this one for that.",
  "too-many": "The registry it copies has too many versions to be compared: well over a hundred thousand.",
  "no-address": "The registry it copies is on another server and has no address on HTTPS.",
  unreachable: "Its server does not reach the address of the registry it copies.",
  refused: "What answers on the address of the registry it copies does not know it.",
  full: "Its disk has no room for what it lacks.",
  silent: "It does not answer.",
  outdated: "One of the two servers runs another version of the panel.",
  failed:
    "Versions have not come after several tries, or the panel can't write beside its images. Its logs say why, or those of the panel.",
};

function describeCopy(
  { projectName, name, trouble, problem, count, currentAt }: LinkHealth["registryCopies"][number],
  now: number,
): { title: string; body: string } {
  const copy = `${projectName}/${name}`;
  if (trouble === "full") {
    return {
      title: `The disk of ${copy} is almost full`,
      body: "This copy of a registry no longer has room for what it lacks. Make some, or give it a disk of its own.",
    };
  }
  if (trouble === "unusual") {
    return {
      title: `${copy} keeps ${count} versions its original no longer has`,
      body: "They are far more than what usually leaves this copy of a registry in a day, so none did. Look at it in the panel, and agree to it if it is right.",
    };
  }
  return {
    title:
      currentAt === null
        ? `${copy} is not a full copy yet`
        : `${copy} has not been up to date for ${duration(now - Date.parse(currentAt))}`,
    body: `${problem === null ? "It goes on copying." : COPY_PROBLEMS[problem]} It lacks ${count} ${count === 1 ? "version" : "versions"} of the registry it copies, as far as is known.`,
  };
}

function watchServer(deps: AppDeps, book: AlertBook, server: Watched, tell: Tell): void {
  const { key, name, health } = server;
  if (health === null) {
    for (const kind of ["service", "docker", "proxy", "certificate", "backup", "cleanup", "copy"]) {
      book.keepAll(`${key}/${kind}`);
    }
    return;
  }
  if (health.services === null) {
    book.keepAll(`${key}/service/`);
  }
  watchOne(book, tell, {
    id: `${key}/docker`,
    ok: health.services !== null,
    lastsMs: LASTS_MS.docker,
    name: "serviceDown",
    wrong: {
      title: `Docker does not answer on ${name}`,
      body: "The panel can neither see nor change what runs there. What was running may still be.",
    },
    back: `Docker answers again on ${name}`,
  });
  if (health.proxy === null) {
    book.keep(`${key}/proxy`);
  } else {
    watchOne(book, tell, {
      id: `${key}/proxy`,
      ok: health.proxy,
      lastsMs: LASTS_MS.proxy,
      name: "serviceDown",
      wrong: {
        title: `The proxy of ${name} is down`,
        body: "None of its sites answers until it runs again.",
      },
      back: `The proxy of ${name} runs again`,
    });
  }
  if (health.lateServerBackup !== null) {
    watchOne(book, tell, {
      id: `${key}/backup`,
      ok: false,
      lastsMs: LASTS_MS.backup,
      name: "backup",
      wrong: {
        title: `The daily backup of ${name} has not run`,
        body: `It was due ${duration(deps.now() - Date.parse(health.lateServerBackup))} ago and has not started: work that does not end is in its way, or the panel can't write.`,
      },
      back: null,
    });
  }
  for (const { projectName, name: service, due } of health.lateBackups) {
    const late = duration(deps.now() - Date.parse(due));
    watchOne(book, tell, {
      id: `${key}/backup/${projectName}/${service}`,
      ok: false,
      lastsMs: LASTS_MS.backup,
      name: "backup",
      wrong: {
        title: `The scheduled backup of ${projectName}/${service} has not run`,
        body: `It was due ${late} ago and waits for its service: an action that does not end, or a restore somebody has to look at first.`,
      },
      back: null,
    });
  }
  for (const { projectName, name: service, reason, count } of health.stalledCleanups) {
    const registry = `${projectName}/${service}`;
    watchOne(book, tell, {
      id: `${key}/cleanup/${registry}/${reason}`,
      ok: false,
      lastsMs: 0,
      name: "scheduleMissed",
      wrong:
        reason === "unusual"
          ? {
              title: `The clean-up of ${registry} has stopped`,
              body: `Its rules would take ${count} versions away in one night, far more than usual, so none was. Look at what they are in the panel, and agree to it if it is right.`,
            }
          : {
              title: `${registry} has not been cleaned up for ${count} days`,
              body: "Nothing is deleted while it can't be told what is used: the registry, or a server of the panel, does not answer. It is tried again every night.",
            },
      back: null,
    });
  }
  for (const copy of health.registryCopies) {
    const about = `${copy.projectName}/${copy.name}`;
    watchOne(book, tell, {
      id: `${key}/copy/${about}`,
      ok: copy.trouble === null,
      lastsMs: 0,
      name: "scheduleMissed",
      wrong: describeCopy(copy, deps.now()),
      back: `${about} is an up-to-date copy again`,
    });
  }
}

function watchCertificates(deps: AppDeps, book: AlertBook, servers: readonly Watched[], tell: Tell): void {
  const items = servers.flatMap(({ key, name, health }): Item[] =>
    (health?.certificates ?? []).flatMap(({ id: certificate, domain, notAfter, imported }) => {
      const left = Date.parse(notAfter) - deps.now();
      const last = left <= (imported ? LAST_DAYS.imported : LAST_DAYS.renewed) * DAY_MS;
      const stage = left <= 0 ? "ended" : last ? "last-days" : "soon";
      const id = `${key}/certificate/${certificate}/${notAfter}/${stage}`;
      if (!book.wrong(id, 0)) {
        return [];
      }
      const when = left <= 0 ? "has ended" : `ends in ${duration(left)}`;
      const how = imported
        ? "It was imported, and does not renew itself: import the next one in the panel."
        : `It should have renewed itself by now. What is in the way is in the log of the proxy of ${name}: most often the name no longer leads to this server, or port 80 is closed.`;
      const title = `The certificate of ${domain} ${when}`;
      const body = left <= 0 ? `Browsers now warn people away from its sites.\n${how}` : how;
      return [{ id, since: book.since(id), line: `${domain} ${when}`, title, body }];
    }),
  );
  tellTogether(
    tell,
    "certificate",
    "certificateExpiring",
    items,
    (count) => `${count} certificates are at their end`,
  );
  for (const { id } of items) {
    book.told(id);
  }
}

/** The panel's own server, as a message calls it. */
function ownName(deps: AppDeps): string {
  return ownServerName(deps) ?? readPanelDomain(deps.db).customDomain ?? "the panel's server";
}

/** A node of an older version has nothing to answer here, and one that is away has nothing at all. */
async function askHealth(deps: AppDeps, row: NodeRow): Promise<LinkHealth | null> {
  const remote = nodesOf(deps).find(row.id);
  if (remote === undefined || !remote.connectedNow) {
    return null;
  }
  try {
    return await remote.client.json(linkHealth, { path: `${LINK_PREFIX}/health`, ...HEALTH_LIMITS });
  } catch (error) {
    deps.logger.debug({ err: error, node: row.id }, "A node did not say how it is");
    return null;
  }
}

async function readOwnHealth(deps: AppDeps): Promise<LinkHealth | null> {
  try {
    return await readHealth(deps);
  } catch (error) {
    deps.logger.warn({ err: error }, "Could not look at how this server is");
    return null;
  }
}

const MAIN = "main";

/** One look at every server of this panel, and a word about what has just turned out to be wrong or over. */
export async function watch(deps: AppDeps, book: AlertBook, tell: Tell): Promise<void> {
  const [own, ...answers] = await Promise.all([
    readOwnHealth(deps),
    ...listNodeRows(deps.db)
      .filter(hasJoined)
      .map(async (row) => ({ row, health: await askHealth(deps, row) })),
  ]);
  // Read after the answers, so that nothing removed meanwhile is told of.
  const rows = new Map(listNodeRows(deps.db).map((row) => [row.id, row]));
  const nodes = answers.flatMap(({ row: { id }, health }) => {
    const row = rows.get(id);
    return row === undefined ? [] : [{ row, health }];
  });
  const servers: Watched[] = [
    { key: MAIN, name: ownName(deps), health: own, services: listServiceIdentities(deps.db) },
    ...nodes.map(({ row, health }) => ({
      key: row.id,
      name: row.name,
      health,
      services: listNodeServices(deps.db, { nodeId: row.id }),
    })),
  ];

  for (const { row } of nodes) {
    watchOne(book, tell, {
      id: `${row.id}/link`,
      ok: nodesOf(deps).stateOf(row).status === "connected",
      lastsMs: LASTS_MS.link,
      name: "serverUnreachable",
      wrong: {
        title: `The server ${row.name} can't be reached`,
        body: `Its sites may still answer. The Nodes page of the panel says what is in the way.${heldWhileAway(deps, row.id)}`,
      },
      back: `The server ${row.name} answers again`,
    });
  }
  for (const server of servers) {
    watchServer(deps, book, server, tell);
  }
  watchServices(deps, book, servers, tell);
  watchCertificates(deps, book, servers, tell);
  const disks = servers.flatMap(({ key, name, health }): ServerDisk[] =>
    (health?.disks ?? []).map((disk) => ({ ...disk, server: key, serverName: name })),
  );
  watchDisks(
    deps,
    book,
    servers.map(({ key }) => key),
    disks,
    tell,
  );
  reportDisks(deps, disks, tell);
  watchImages(deps, book, tell, ownName(deps));
  watchModels(deps, book, tell);
  book.close();
}

const running = new WeakMap<AppDeps, () => void>();

export function startAlerts(deps: AppDeps): void {
  const book = new AlertBook(deps);
  let looking = false;
  const timer = setInterval(() => {
    // A look that takes longer than a minute, at a node slow to answer, is waited for.
    if (looking) {
      return;
    }
    looking = true;
    watch(deps, book, (event, to) => emitEvent(deps, event, to))
      .catch((error: unknown) => {
        deps.logger.warn({ err: error }, "Could not look at how the servers are");
      })
      .finally(() => {
        looking = false;
      });
  }, MINUTE_MS);
  timer.unref();
  running.set(deps, () => clearInterval(timer));
}

export function stopAlerts(deps: AppDeps): void {
  running.get(deps)?.();
  running.delete(deps);
}
