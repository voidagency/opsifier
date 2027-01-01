import {
  type AllowlistEntry,
  type AllowlistState,
  type ApprovalWhat,
  type CreateAllowlistEntryRequest,
  createAllowlistEntryRequest,
  type DirectServer,
  type DirectVisitorsState,
  isOutsideVersion,
  type OutsideDeliveryList,
  type OutsideSite,
  outsideDeliveryRequest,
  type ServerPurposeState,
  serverConfirmWords,
  setDirectNameRequest,
  setDirectVisitorsRequest,
} from "@opsifier/contract";
import type { ZodType } from "zod";
import { AppError, badRequest, conflict, issuesToFields, notFound } from "../../core/errors";
import type { Askable, AskableCall } from "../access/policy";

/** A call somebody asks for, before anything was made of it. */
export interface Asked {
  call: AskableCall;
  body: unknown;
  /** What it was said to change when it was asked for. Not known yet the first time. */
  told: ApprovalWhat | undefined;
  /** Reads a page of the API, with the rights of whoever asks, or approves. */
  read<T>(path: string): Promise<T>;
}

/** Somebody made that change already, by hand or by another request: nothing is left to do, or wrong. */
export class AlreadySo extends AppError {}

export interface Prepared {
  /** What the call is made with, once approved: as its own schema reads what was sent. */
  body: unknown;
  what: ApprovalWhat;
}

const PANEL_SERVER = "the panel's server";

const pageOf = (server: string | null): string => (server === null ? "/api/v1" : `/api/v1/nodes/${server}`);

function parsed<T>(schema: ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body ?? {});
  if (!result.success) {
    throw badRequest("validation_failed", "Some fields need attention.", issuesToFields(result.error.issues));
  }
  return result.data;
}

const same = (one: { project: string; service: string }, other: { project: string; service: string }) =>
  one.project === other.project && one.service === other.service;

/** Where the visitors of a service go through that server's password. */
async function addressesOf(
  { call: { server }, read }: Asked,
  of: { project: string; service: string },
): Promise<string[]> {
  const { domains } = await read<ServerPurposeState>(`${pageOf(server)}/server-purpose`);
  const hosts = domains
    .filter((domain) => same(domain, of) && domain.status !== "public")
    .map(({ host, path, wildcard }) => `${wildcard ? "*." : ""}${host}${path === "/" ? "" : path}`);
  return inOrder(hosts);
}

/** Each once, and always in the same order: another order is no change to read again. */
const inOrder = (addresses: readonly string[]): string[] => [...new Set(addresses)].sort();

const exemptedPath = (entry: CreateAllowlistEntryRequest | AllowlistEntry): string | undefined =>
  entry.kind === "method" ? entry.path : undefined;

/** What an exemption lets through, as it is told: `/files/*`, or `OPTIONS /api/*`. */
const openedBy = (entry: AllowlistEntry): string =>
  entry.kind === "method" ? `${entry.value} ${entry.path}` : entry.value;

async function exemption(asked: Asked): Promise<Prepared> {
  const { server } = asked.call;
  const entry = parsed(createAllowlistEntryRequest, asked.body);
  const { project, service, kind, value } = entry;
  const path = exemptedPath(entry);
  const { entries, services } = await asked.read<AllowlistState>(
    `${pageOf(server)}/server-purpose/allowlist`,
  );
  if (!services.some((one) => same(one, entry))) {
    throw notFound(
      `No visitor of ${project}/${service} goes through the password of ${server ?? PANEL_SERVER}.`,
    );
  }
  if (
    entries.some(
      (one) => same(one, entry) && one.kind === kind && one.value === value && exemptedPath(one) === path,
    )
  ) {
    throw new AlreadySo(409, "allowlist_entry_exists", "This is open without the password already.");
  }
  const on = `${project}/${service}`;
  const titles = {
    path: `Open ${value} on ${on} without the server's password`,
    ip: `Let visitors from ${value} into ${on} without the server's password`,
    method: `Let ${value} requests to ${path} through on ${on} without the server's password`,
  };
  return {
    body: entry,
    what: {
      action: `exemption_${kind}`,
      title: titles[kind],
      server,
      project,
      service,
      values: { value, ...(path === undefined ? {} : { path }) },
      addresses: await addressesOf(asked, entry),
    },
  };
}

/** Whether an exemption opens what somebody was told would close. */
const isTold = (entry: AllowlistEntry, told: ApprovalWhat | undefined): boolean =>
  told !== undefined &&
  entry.project === told.project &&
  entry.service === told.service &&
  openedBy(entry) === told.values.value;

async function exemptionRemoval(asked: Asked): Promise<Prepared> {
  const { server, names } = asked.call;
  const { entries } = await asked.read<AllowlistState>(`${pageOf(server)}/server-purpose/allowlist`);
  const entry = entries.find(({ id }) => id === names[0]);
  if (entry === undefined) {
    if (entries.some((one) => isTold(one, asked.told))) {
      throw conflict(
        "approval_outdated",
        "Somebody closed this and opened it again in the meantime: it is open. Ask for it again.",
      );
    }
    throw new AlreadySo(404, "not_found", "This exemption does not exist.");
  }
  const { project, service } = entry;
  const opened = openedBy(entry);
  return {
    body: undefined,
    what: {
      action: "exemption_removed",
      title: `Ask for the server's password again at ${opened} on ${project}/${service}`,
      server,
      project,
      service,
      values: { value: opened },
      addresses: await addressesOf(asked, entry),
    },
  };
}

async function proxyRestart({ call: { server }, read }: Asked): Promise<Prepared> {
  if (server !== null) {
    // Says at once that there is no such server, or that it can't be reached.
    await read(`${pageOf(server)}/server-purpose`);
  }
  return {
    // The word a person types on that page: approving it says as much.
    body: { confirm: serverConfirmWords.proxyRestart },
    what: {
      action: "proxy_restart",
      title: `Restart the proxy of ${server ?? PANEL_SERVER}`,
      server,
      project: null,
      service: null,
      values: {},
      addresses: [],
    },
  };
}

async function directServer({ call: { names }, read }: Asked): Promise<DirectServer> {
  const { servers } = await read<DirectVisitorsState>("/api/v1/direct-visitors");
  const server = servers.find(({ node }) => node === names[0]);
  if (server === undefined) {
    throw notFound(`This panel has no server called ${names[0]}.`);
  }
  return server;
}

/**
 * Whether the sites would then open to everybody. Never without somebody having said so, and the call only
 * says so when this is true: whoever approves it is warned, or it opens nothing.
 */
function opensThem({ node, password }: DirectServer, direct: boolean, isAccepted: boolean): boolean {
  if (!direct) {
    return false;
  }
  if (password === null) {
    throw conflict(
      "direct_password_unknown",
      `${node} can't say whether it asks for a password. Try again once it is connected and up to date.`,
      undefined,
      { node },
    );
  }
  if (password !== "lost") {
    return false;
  }
  if (!isAccepted) {
    throw conflict(
      "direct_password_lost",
      `${node} is in production: its sites would open without the password this panel's server asks for. Say so with withoutPassword.`,
      undefined,
      { node },
    );
  }
  return true;
}

async function visitorsOfServer(asked: Asked): Promise<Prepared> {
  const body = parsed(setDirectVisitorsRequest, asked.body);
  const server = await directServer(asked);
  const { node } = server;
  const opens = opensThem(server, body.on, body.withoutPassword);
  return {
    body: { ...body, withoutPassword: opens },
    what: {
      action: body.on ? "visitors_direct" : "visitors_panel",
      title: body.on
        ? `Send the visitors of every site of ${node} straight to it`
        : `Bring the visitors of every site of ${node} back through ${PANEL_SERVER}`,
      server: node,
      project: null,
      service: null,
      values: opens ? { open: "yes" } : {},
      addresses: inOrder(server.sites.map(({ name }) => name)),
    },
  };
}

async function visitorsOfSite(asked: Asked): Promise<Prepared> {
  const body = parsed(setDirectNameRequest, asked.body);
  const server = await directServer(asked);
  const { node, sites } = server;
  const site = sites.find(({ name }) => name === asked.call.names[1]);
  if (site === undefined) {
    throw notFound(`Nothing on ${node} answers on ${asked.call.names[1]}.`);
  }
  if (body.direct && site.obstacle !== null) {
    throw conflict("direct_not_possible", `${site.name} can't be sent straight to ${node} from here.`);
  }
  const opens = opensThem(server, body.direct, body.withoutPassword);
  return {
    body: { ...body, withoutPassword: opens },
    what: {
      action: body.direct ? "site_direct" : "site_panel",
      title: body.direct
        ? `Send the visitors of ${site.name} straight to ${node}`
        : `Bring the visitors of ${site.name} back through ${PANEL_SERVER}`,
      server: node,
      project: null,
      service: null,
      values: {
        value: site.name,
        ...(opens ? { open: "yes" } : {}),
      },
      addresses: [site.name],
    },
  };
}

/** A site on somebody else's server, and what the program there was last heard to run. */
async function siteElsewhere({ call: { names }, read }: Asked) {
  const path = `/api/v1/outside-sites/${names[0]}`;
  const [site, { program, deliveries }] = await Promise.all([
    read<OutsideSite>(path),
    read<OutsideDeliveryList>(`${path}/deliveries?limit=50`),
  ]);
  if (program === null) {
    throw notFound(`Nobody has written what puts the versions of ${site.name} online.`);
  }
  if (!program.delivers) {
    throw conflict("outside_delivers_nothing", `The program of ${site.name} puts no version online.`);
  }
  return { site, program, deliveries };
}

/** What a request about one of them says, but for its sentence. */
const aboutSite = ({ name, host, project }: OutsideSite, values: ApprovalWhat["values"]) => ({
  server: null,
  project,
  service: null,
  values: { site: name, ...values },
  addresses: [host],
});

async function outsideDelivery(asked: Asked): Promise<Prepared> {
  const body = parsed(outsideDeliveryRequest, asked.body);
  const { site, program } = await siteElsewhere(asked);
  const { version } = body;
  if (!isOutsideVersion(program.versions, version)) {
    throw badRequest("validation_failed", `Only versions like ${program.versions} are put online there.`);
  }
  return {
    body,
    what: {
      action: "outside_delivery",
      title: `Put ${version} of ${site.name} online`,
      ...aboutSite(site, { value: version }),
    },
  };
}

async function outsideReturn(asked: Asked): Promise<Prepared> {
  const { site, deliveries } = await siteElsewhere(asked);
  const last = deliveries.find(({ id }) => id === asked.call.names[1]);
  if (last === undefined) {
    throw notFound("No such delivery.");
  }
  if (!last.canGoBack || last.previous === null) {
    throw conflict(
      "outside_no_way_back",
      "There is only a way back from the last version that was put online.",
    );
  }
  return {
    body: undefined,
    what: {
      action: "outside_return",
      title: `Bring ${site.name} back to ${last.previous}, from ${last.version}`,
      ...aboutSite(site, { value: last.previous, from: last.version }),
    },
  };
}

/**
 * What each call would change, in terms a page can say to a person. It is worked out when somebody asks,
 * with their own rights, so that what can't be done is refused before anyone is called to read it. And once
 * more before the call is made, with those of whoever approved it: a name can be given to something else in
 * the meantime.
 */
export const catalogue: Record<Askable, (asked: Asked) => Promise<Prepared>> = {
  exemption,
  "exemption-removal": exemptionRemoval,
  "proxy-restart": proxyRestart,
  "direct-server": visitorsOfServer,
  "direct-site": visitorsOfSite,
  "outside-delivery": outsideDelivery,
  "outside-return": outsideReturn,
};
