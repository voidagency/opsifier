import {
  BOX_IDE_API_PREFIX,
  DEPLOY_TRIGGER_PATH,
  endOfLog,
  readActionQuery,
  revealServerBackupKeyRequest,
  startCheckedDeployRequest,
  templateInstall,
} from "@opsifier/contract";
import type { Context, MiddlewareHandler } from "hono";
import { hashToken, requireSessionPrincipal, toLinkActor } from "../../core/auth";
import type { AppDeps, AppEnv } from "../../core/context";
import { badRequest, conflict, serviceUnavailable, validationResponse } from "../../core/errors";
import { closed } from "../../core/openapi";
import { requestAccess } from "../access/guard";
import { isServerPage } from "../access/policy";
import { findAction } from "../actions/repo";
import { requireReadableAction, requireStoppableAction } from "../actions/service";
import { createAuthService } from "../auth/service";
import { madeBy } from "../images/made";
import { keptFrom, refuseTrigger } from "../pipeline/barrier";
import { prepareNode } from "../registry/cleanup/others";
import { assertNotSwitching } from "../registry/copies/meanwhile";
import { bodyOf } from "../requests/body";
import { tryOut } from "../requests/dry-run";
import { findServiceByToken, findServiceByWebhook } from "../service-tabs/deployments/trigger";
import { findInstall } from "../templates/service";
import { createOnNode, nameInstalled, renameOnNode } from "./creation";
import { findByDeployToken, findByWebhook, findNodeService, type NodeServiceRow } from "./directory";
import {
  assertSameVersion,
  bringUpToDate,
  isOfAnotherVersion,
  isSafe,
  named,
  type Place,
  settle,
  succeeded,
} from "./exchange";
import { type ForwardOptions, forwarded, toResponse } from "./forward";
import { askNodes, nodesWith } from "./gather";
import { nodesOf } from "./manager";
import { unreachable } from "./remote";
import { findNode, findNodeByName, type NodeRow } from "./repo";
import { getNode, requireNode } from "./service";

const API = "/api/v1/";
const BEARER = /^Bearer\s+(\S+)$/i;

/** What a node of another version still does for its services. Their settings wait for it to be updated. */
const RUNS_A_SERVICE = new Set(["start", "stop", "restart", "deploy"]);

/** The page of a server that asks people to prove again who they are. */
const NEEDS_PROOF = "server/backup/key";

interface AskOptions extends ForwardOptions {
  /** The answer says which node it is about, on itself or where this puts it. */
  names?: boolean | Place;
  /** Nothing in this panel's lists can change with it. */
  aside?: boolean;
}

/** Passes the request on to a node as it came, and its answer back. */
async function ask(
  deps: AppDeps,
  c: Context<AppEnv>,
  node: NodeRow,
  options: AskOptions = {},
): Promise<Response> {
  const remote = nodesOf(deps).reach(node);
  await bringUpToDate(deps, node, remote);
  const text = c.req.bodyCache.text === undefined ? undefined : await c.req.text();
  const answer = await remote.send(forwarded(deps, c, { ...options, text }));
  if (!isSafe(c.req.method) && succeeded(answer) && options.aside !== true) {
    await settle(remote, answer);
  }
  const { names = answer.statusCode === 202 } = options;
  return names === false
    ? toResponse(c, answer)
    : named(c, answer, node.name, names === true ? undefined : names);
}

function nodeOf(deps: Pick<AppDeps, "db">, row: Pick<NodeServiceRow, "nodeId">): NodeRow {
  const node = findNode(deps.db, row.nodeId);
  if (node === undefined) {
    throw new Error("The directory names a node that is gone.");
  }
  return node;
}

/** What a checked deployment may say, held to its fields as the route that takes one here holds it to them. */
const checkedDeploy = closed(startCheckedDeployRequest);

/**
 * A checked deployment, which can be asked for by the number of a build. Images are built and named here, so
 * the node is told what that build made, and which name leads to it.
 */
async function deployChecked(
  deps: AppDeps,
  c: Context<AppEnv>,
  node: NodeRow,
  project: string,
): Promise<Response> {
  const body = await bodyOf(c);
  if (body === null) {
    // Nothing was said, or nothing that a route could read: that server answers it as this one would.
    return ask(deps, c, node);
  }
  const read = checkedDeploy.safeParse(body);
  if (!read.success) {
    // Never passed on as it came: what a build made is for this panel to tell, and for nobody else.
    return validationResponse(c, read.error.issues);
  }
  const { image, build, dryRun } = read.data;
  if (image === undefined || build === undefined) {
    return ask(deps, c, node, { body: read.data });
  }
  const find = () => madeBy(deps, project, { image, build });
  if (dryRun === true) {
    const tried = await tryOut(async (check) => {
      check(find);
      return [];
    });
    if (!tried.wouldRun) {
      return c.json(tried, 200);
    }
  }
  return ask(deps, c, node, { body: { ...read.data, made: find() } });
}

/** `projects/{project}/services/{service}/…`: everything there is to do with a service on a node. */
async function fromService(
  deps: AppDeps,
  c: Context<AppEnv>,
  [project, part, service, ...rest]: readonly string[],
): Promise<Response | null> {
  const { method } = c.req;
  if (project === undefined || part !== "services" || service === undefined) {
    return null;
  }
  const row = findNodeService(deps.db, project, service);
  // `services/definition` creates a service, even in a project that has one of that name.
  if (row === undefined || row.serviceId === null || (rest.length === 0 && method === "POST")) {
    return null;
  }
  if (rest[0] === "registry" && ["copies", "copy", "projects"].includes(rest[1] ?? "")) {
    // A registry, its copies and the projects it is open to are on several servers, and only this panel
    // knows them all.
    return null;
  }
  const node = nodeOf(deps, row);
  if (!isSafe(method)) {
    if (rest[0] === "studio") {
      throw conflict(
        "studio_on_main",
        `The Studio works with services of the panel's own server, and ${service} runs on ${node.name}.`,
        undefined,
        { service, node: node.name },
      );
    }
    if (!(rest.length === 1 && RUNS_A_SERVICE.has(rest[0] ?? ""))) {
      assertSameVersion(deps, node);
    }
  }
  if (method === "DELETE" && rest.length === 0) {
    assertNotSwitching(deps, ({ id }) => id === row.serviceId);
  }
  const asksWhatIsUsed =
    (method === "POST" && rest[1] === "cleanup") || (method === "DELETE" && rest[1] === "tags");
  if (rest[0] === "registry" && asksWhatIsUsed) {
    await prepareNode(deps, node);
  }
  if (method === "POST" && rest.length === 1 && rest[0] === "checked-deploys") {
    return deployChecked(deps, c, node, project);
  }
  if (method === "POST" && rest.length === 1 && rest[0] === "rename") {
    return renameOnNode(deps, c, node, { projectName: project, serviceName: service });
  }
  return ask(deps, c, node, rest.length === 0 && isSafe(method) ? { names: true } : {});
}

/** `projects/{project}/templates/{install}…`: only the server it was installed on knows it. */
async function fromInstall(
  deps: AppDeps,
  c: Context<AppEnv>,
  [project, part, install, ...rest]: readonly string[],
): Promise<Response | null> {
  if (project === undefined || part !== "templates" || install === undefined) {
    return null;
  }
  const nodes = nodesWith(deps, project);
  if (nodes.length === 0 || findInstall(deps, project, install) !== undefined) {
    return null;
  }
  const path = `${API}projects/${project}/templates/${install}`;
  const asked = await askNodes(deps, c, nodes, templateInstall, { path });
  const holder = asked.find(({ value }) => value !== null)?.node;
  if (holder === undefined) {
    const away = nodes.find((node) => !nodesOf(deps).find(node.id)?.connectedNow);
    if (away !== undefined) {
      throw unreachable(away.name);
    }
    return null;
  }
  if (!isSafe(c.req.method)) {
    assertSameVersion(deps, holder);
  }
  return ask(deps, c, holder, rest.length === 0 && isSafe(c.req.method) ? { names: nameInstalled } : {});
}

/** `projects/…`: a list to bring up to date, services to create on a node, or one that is on a node. */
async function fromProject(
  deps: AppDeps,
  c: Context<AppEnv>,
  segments: readonly string[],
): Promise<Response | null> {
  const [project, ...rest] = segments;
  if (rest.length === 0) {
    if (isSafe(c.req.method)) {
      await nodesOf(deps).freshen(project);
    }
    return null;
  }
  return (
    (await createOnNode(deps, c, project ?? "", rest.join("/"))) ??
    (await fromService(deps, c, segments)) ??
    (await fromInstall(deps, c, segments))
  );
}

/** `ide/{project}/{service}/…`: opened with a token of the box, which only its node can check. */
async function fromIde(
  deps: AppDeps,
  c: Context<AppEnv>,
  [project, service]: readonly string[],
): Promise<Response | null> {
  const row =
    project === undefined || service === undefined ? undefined : findNodeService(deps.db, project, service);
  if (row === undefined || row.serviceId === null) {
    return null;
  }
  const node = nodeOf(deps, row);
  const isKept = () =>
    keptFrom(deps, "key", { projectName: row.projectName, serviceName: row.name }) !== null;
  if (
    !nodesOf(deps).find(node.id)?.connectedNow ||
    // Its server would write what this one was told to keep from every program.
    (!isSafe(c.req.method) && isOfAnotherVersion(deps, node) && isKept())
  ) {
    // Whoever asks has shown nothing yet, so this names nothing either.
    throw serviceUnavailable("ide_unreachable", "The server of this box can't be reached right now.");
  }
  return ask(deps, c, node, { actor: { kind: "none" }, keepAuthorization: true, aside: true });
}

/** `deploy…`: a deployment trigger or a push from GitHub, each with a credential of its own. */
async function fromTrigger(
  deps: AppDeps,
  c: Context<AppEnv>,
  [first, second]: readonly string[],
): Promise<Response | null> {
  let row: NodeServiceRow | undefined;
  if (first === "hook") {
    if (second !== undefined && findServiceByWebhook(deps, second) === undefined) {
      row = findByWebhook(deps.db, second);
    }
  } else {
    const token = first ?? BEARER.exec(c.req.header("authorization") ?? "")?.[1];
    if (token !== undefined && findServiceByToken(deps, token) === undefined) {
      row = findByDeployToken(deps.db, hashToken(token));
    }
  }
  if (row === undefined) {
    return null;
  }
  const node = nodeOf(deps, row);
  const target = { projectName: row.projectName, serviceName: row.name };
  const refusal = keptFrom(deps, "key", target);
  if (refusal !== null && first !== "hook") {
    // It has shown the token of this very service.
    throw refuseTrigger(deps, target, "trigger", refusal);
  }
  if (refusal !== null && isOfAnotherVersion(deps, node)) {
    // Its server would deploy it. A push has shown nothing before its signature is checked, so this names nothing.
    refuseTrigger(deps, target, "webhook", refusal);
    throw serviceUnavailable("webhook_unavailable", "This webhook can't deploy anything right now.");
  }
  return ask(deps, c, node, { actor: { kind: "none" }, keepAuthorization: true });
}

/** `actions/{id}`: this panel has a copy of what ran on a node, and the node has its log. */
async function fromAction(
  deps: AppDeps,
  c: Context<AppEnv>,
  [id, part, ...more]: readonly string[],
): Promise<Response | null> {
  const row = id === undefined || more.length > 0 ? undefined : findAction(deps.db, id);
  const node = row?.node == null ? undefined : findNodeByName(deps.db, row.node);
  if (row === undefined || node === undefined) {
    return null;
  }
  const access = requestAccess(deps, c);
  if (part === "cancel" && c.req.method === "POST") {
    requireStoppableAction(deps, row.id, access);
    return ask(deps, c, node, { names: true });
  }
  const asked = readActionQuery.safeParse(c.req.query());
  if (part !== undefined || !isSafe(c.req.method) || !asked.success) {
    return null;
  }
  requireReadableAction(deps, row.id, access);
  if (!nodesOf(deps).find(node.id)?.connectedNow) {
    return null;
  }
  let ended = false;
  const answer = await ask(deps, c, node, {
    names: (action, where) => {
      // What it is about is what this panel files it under, not what the node calls it.
      Object.assign(action, {
        node: where,
        projectName: row.projectName,
        serviceName: row.serviceName,
      });
      if (typeof action.log === "string") {
        // A node of an earlier version gives all of it, whatever was asked for.
        const read = { log: action.log, logTruncated: action.logTruncated === true };
        Object.assign(action, endOfLog(read, asked.data.lines));
      }
      ended = action.finishedAt !== null;
    },
  });
  if (ended) {
    // Whoever hears of its end goes on to look at what came of it.
    await nodesOf(deps).reach(node).concluded(row.id);
  }
  // A server set up anew has forgotten it, and the copy is what is left.
  return answer.status === 404 ? null : answer;
}

/**
 * What a server only tells someone who has just proved who they are. That is for this panel to ask: it
 * has their password and their code, a node has neither, and what they typed goes no further than here.
 */
async function withProof(deps: AppDeps, c: Context<AppEnv>): Promise<AskOptions> {
  const principal = requireSessionPrincipal(c);
  const proof = revealServerBackupKeyRequest.safeParse(await c.req.json().catch(() => undefined));
  if (!proof.success) {
    throw badRequest("validation_failed", "Some fields need attention.");
  }
  await createAuthService(deps).confirmIdentity(principal, proof.data);
  return { body: {}, actor: toLinkActor({ ...principal, proved: true }) };
}

/** `nodes/{node}/…`: what this panel shows of its own server, for one of the others. */
async function fromServerPage(
  deps: AppDeps,
  c: Context<AppEnv>,
  [name, ...page]: readonly string[],
): Promise<Response | null> {
  if (name === undefined || !isServerPage(page)) {
    return null;
  }
  // A node the caller has no part in looks like none at all, as in the list of nodes.
  getNode(deps, name, requestAccess(deps, c));
  const node = requireNode(deps, name);
  if (!isSafe(c.req.method)) {
    if (page[0] === "system" && page[1] === "update") {
      // It goes forward with its panel, and only back by itself: to where it was when the panel went back.
      if (page[2] !== "rollback") {
        return null;
      }
    } else {
      assertSameVersion(deps, node);
    }
  }
  const { pathname } = new URL(c.req.url);
  const prefix = `${API}nodes/${name}/`;
  if (!pathname.startsWith(prefix)) {
    return null;
  }
  const proof = page.join("/") === NEEDS_PROOF && c.req.method === "POST" ? await withProof(deps, c) : {};
  return ask(deps, c, node, { path: `${API}${pathname.slice(prefix.length)}`, ...proof });
}

async function fromNode(deps: AppDeps, c: Context<AppEnv>): Promise<Response | null> {
  const { path } = c.req;
  if (path === DEPLOY_TRIGGER_PATH || path.startsWith(`${DEPLOY_TRIGGER_PATH}/`)) {
    return fromTrigger(
      deps,
      c,
      path
        .slice(DEPLOY_TRIGGER_PATH.length + 1)
        .split("/")
        .filter(Boolean),
    );
  }
  if (path.startsWith(BOX_IDE_API_PREFIX)) {
    return fromIde(deps, c, path.slice(BOX_IDE_API_PREFIX.length).split("/"));
  }
  const [root, ...rest] = path.slice(API.length).split("/");
  switch (root) {
    case "projects":
      return fromProject(deps, c, rest);
    case "actions":
      return fromAction(deps, c, rest);
    case "nodes":
      return fromServerPage(deps, c, rest);
    default:
      return null;
  }
}

/**
 * Whether the path is written the one way it can be: the rights were checked on what this panel reads in
 * it, and the node reads it again. One that is not names nothing on any node.
 */
function isPlain(url: string): boolean {
  const start = url.indexOf("/", url.indexOf(":") + 3);
  const end = url.slice(start).search(/[?#]/);
  const written = start === -1 ? "/" : end === -1 ? url.slice(start) : url.slice(start, start + end);
  return written === new URL(url).pathname;
}

/**
 * Sends each request where its answer is. It runs once the caller is known and has the right to ask, by
 * this panel's own table; the node then checks again, with its copy of the same rights.
 */
export function relayToNodes(deps: AppDeps): MiddlewareHandler<AppEnv> {
  const nodes = nodesOf(deps);
  return async (c, next) => {
    const answer = isPlain(c.req.url) ? await fromNode(deps, c) : null;
    if (answer !== null) {
      return answer;
    }
    await next();
    if (!isSafe(c.req.method) && c.res.ok) {
      nodes.changed();
    }
  };
}
