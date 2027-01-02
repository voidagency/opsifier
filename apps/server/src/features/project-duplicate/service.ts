import type {
  DuplicateDataMode,
  DuplicateProjectFields,
  ProjectSummary,
  SandboxLimits,
} from "@opsifier/contract";
import { duplicateActionType, MAILBOX_NAME, MAX_SERVICES_PER_PROJECT } from "@opsifier/contract";
import type { ActionContext, ActionRow } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import { AppError, conflict } from "../../core/errors";
import { requireToGiveHostAccess } from "../access/guard";
import type { Access } from "../access/rules";
import {
  leaveNameToNode,
  listNodeServices,
  namesElsewhere,
  releaseName,
  reserveName,
} from "../nodes/directory";
import { assertSameVersion } from "../nodes/exchange";
import { nodesWith } from "../nodes/gather";
import { nodesOf } from "../nodes/manager";
import { assertTakesNew } from "../nodes/panel-server";
import { unreachable } from "../nodes/remote";
import type { NodeRow } from "../nodes/repo";
import type { WorkContext } from "../nodes/work";
import { mayChangeNow } from "../pipeline/barrier";
import { readProject } from "../private-network/plan";
import { isNetworked, setNetworked } from "../private-network/repo";
import { projectMoving } from "../project-move/hold";
import { findOpenMove } from "../project-move/repo";
import { deleteProject, findProject, updateProjectEnv } from "../projects/repo";
import { createProject } from "../projects/service";
import { openToCopy, openToSource } from "../registry/projects/copied-project";
import { modelUnfit } from "../sandboxes/fit";
import { networkNames } from "../services/compile/names";
import { countServices, listServiceIdentities } from "../services/repo";
import { assertNameFits, requireProject } from "../services/service";
import { copyMemberships, namesOnNode } from "./repo";
import { here, type Side, there } from "./sides";
import type { AskedPlan, PlannedService, Triable } from "./wire";

export const copyTiming = {
  /** How long a server has to say what it would copy, while somebody waits for the answer. */
  planMs: 60_000,
  /** How long it has to make its services, which is a matter of moments. */
  writeMs: 60_000,
};

/** The services of the project that one server runs, and copies. */
interface Part {
  side: Side;
  services: PlannedService[];
  /** Whether a node was asked to make them: from then on, it is its list that says which names are in use. */
  asked: boolean;
}

/** What makes a sandbox of a copy: which one it is, and what each of its services is held to. */
export interface SandboxCopy {
  id: string;
  limits: SandboxLimits;
}

/** Sandboxes are made one after the other: several at once would weigh on all that the server runs. */
const SANDBOX_LANE = "sandboxes";

/** The step that begins once all of the data is in the copy. */
const DEPLOY_PHASE = "deploy-copy";

interface DuplicatePlan {
  source: string;
  copy: string;
  data: DuplicateDataMode;
  deploy: boolean;
  /** Whether its mail is held from the start. */
  holdMail: boolean;
  /** Whether the network of the copy leads nowhere. */
  closed: boolean;
  sandbox: SandboxCopy | null;
  parts: Part[];
  /** What the project has on nodes, in words, when none of it comes along. */
  leftOut: string[];
  /** What a registry of the panel opens to the copy as it does to the source, in words. */
  opened: string[];
}

/** For what is asked while somebody waits for the answer, and says nothing on the way. */
const quietly = (signal: AbortSignal): WorkContext => ({ signal, log: () => {} });

/**
 * The copy's services keep answering to the source's names, and `shop` + `a-b` is also what `shop-a` +
 * `b` is called. Two of them can't share an address, so such a name for the copy is refused.
 */
function assertNamesApart(copy: string, services: readonly PlannedService[]): void {
  const taken = services.some((service) =>
    services.some(
      (other) =>
        other !== service &&
        [...networkNames(copy, other.name), other.name].some((name) => service.formerNames.includes(name)),
    ),
  );
  if (taken) {
    throw conflict(
      "address_taken",
      "This name can't be used: two services of the copy would answer to the same one.",
      { name: "Two services of the copy would answer to the same name" },
    );
  }
}

/** The servers that have something of a project, each of which makes its own part of the copy. */
function sidesOf(deps: AppDeps, project: string, unattended: boolean): Side[] {
  const sides: Side[] = [];
  if (countServices(deps.db, project) > 0) {
    assertTakesNew(deps, null);
    sides.push(here(deps));
  }
  // The steps of a scenario only know what is on this server.
  for (const node of unattended ? [] : nodesWith(deps, project)) {
    assertTakesNew(deps, node);
    assertSameVersion(deps, node);
    sides.push(there(deps, node));
  }
  return sides;
}

/**
 * What a node says of the services this panel knows it has, and of no other. Null when it leaves one out, which
 * is there no more or not yet.
 */
function answeredFor(
  deps: AppDeps,
  project: string,
  node: NodeRow,
  services: readonly PlannedService[],
): PlannedService[] | null {
  const said = new Map(services.map((service) => [service.name, service]));
  const known = namesOnNode(deps.db, project, node.id);
  return known.every((name) => said.has(name)) ? known.flatMap((name) => said.get(name) ?? []) : null;
}

/** A name for the mailbox of each server, which nothing of the project has on any of them. */
function namesForMailboxes(deps: AppDeps, project: string, count: number): string[] {
  const taken = new Set([
    ...listServiceIdentities(deps.db).flatMap(({ projectName, name }) =>
      projectName === project ? [name] : [],
    ),
    ...namesElsewhere(deps.db, project),
  ]);
  if (taken.size + count > MAX_SERVICES_PER_PROJECT) {
    throw conflict(
      "too_many_services",
      `${project} holds as many services as a project can, so its copy has no room for a mailbox.`,
    );
  }
  const names: string[] = [];
  for (let attempt = 1; names.length < count; attempt += 1) {
    const name = attempt === 1 ? MAILBOX_NAME : `${MAILBOX_NAME}-${attempt}`;
    if (!taken.has(name)) {
      names.push(name);
    }
  }
  return names;
}

/** Asks each server what it would copy. */
async function planParts(
  deps: AppDeps,
  sides: readonly Side[],
  {
    source,
    copy,
    ...asked
  }: { source: string; copy: string } & Omit<AskedPlan, "project" | "copy" | "mailbox">,
  /** What to call the mailbox of each, when the copy is given some. */
  mailboxes: readonly string[],
  asker: AbortSignal,
): Promise<Part[]> {
  const parts = await Promise.all(
    sides.map(async (side, index): Promise<Part> => {
      const { node } = side;
      const mailbox = mailboxes[index] ?? null;
      // What it still has of a project that was just deleted goes first, or it would seem to be in the way.
      await side.tell();
      const limit = AbortSignal.timeout(copyTiming.planMs);
      const { services } = await side
        .run("plan", { project: source, copy, mailbox, ...asked }, quietly(AbortSignal.any([asker, limit])))
        .catch((error: unknown) => {
          // It is there, and never comes to an answer.
          throw node !== null && limit.aborted && !asker.aborted ? unreachable(node.name) : error;
        });
      if (node === null) {
        return { side, services, asked: false };
      }
      let answered = answeredFor(deps, source, node, services);
      if (answered === null) {
        await side.read();
        answered = answeredFor(deps, source, node, services);
      }
      // A copy that went without one of them would look whole, and not be.
      if (answered === null) {
        throw new AppError(
          409,
          "node_out_of_step",
          `Something of ${source} is being made or removed on ${node.name}. Try again in a moment.`,
          undefined,
          undefined,
          { node: node.name },
        );
      }
      const given = services.filter((one) => one.mailbox?.isGiven === true && one.name === mailbox);
      // Its services would write to people, when they were to write to nobody.
      if (mailbox !== null && ![...given, ...answered].some((one) => one.mailbox !== null)) {
        throw new AppError(
          409,
          "node_out_of_step",
          `${node.name} gives the copy no mailbox, so nothing was copied.`,
          undefined,
          undefined,
          { node: node.name },
        );
      }
      return { side, services: [...given, ...answered], asked: false };
    }),
  );
  return parts.filter(({ services }) => services.length > 0);
}

/** A service of a project, and the server that runs it, in a word. */
export interface TriableThere extends Triable {
  server: string;
}

/**
 * Asks each server of a project what the copies of its services would touch that is not theirs: it alone sees all that
 * these are given. Read only.
 */
export async function askForTrial(
  deps: AppDeps,
  project: string,
  asker: AbortSignal,
): Promise<TriableThere[]> {
  const told = await Promise.all(
    sidesOf(deps, project, false).map(async ({ node, label, run }) => {
      const limit = AbortSignal.timeout(copyTiming.planMs);
      const { services } = await run("trial", { project }, quietly(AbortSignal.any([asker, limit]))).catch(
        (error: unknown) => {
          throw node !== null && limit.aborted && !asker.aborted ? unreachable(node.name) : error;
        },
      );
      return services.map((service) => ({ ...service, server: label }));
    }),
  );
  return told.flat();
}

/**
 * Makes a new project with the source's settings and services, then copies their data and deploys them in an
 * Action. Each service goes on the server its original is on, which does its own part. Everything that can be
 * refused is refused before the project is made. A source that reaches the server can only be copied by someone
 * allowed to give a service that access. What is open to the source in a registry of the panel is opened to
 * the copy, which could not run without. `asker` lets go when nobody waits for the answer any more. `sandbox`
 * makes one of the copy, of a project an administrator said that programs may have copied.
 */
export async function duplicateProject(
  deps: AppDeps,
  sourceName: string,
  request: DuplicateProjectFields,
  access: Access | null,
  actorEmail: string | undefined,
  asker: AbortSignal = new AbortController().signal,
  sandbox: SandboxCopy | null = null,
): Promise<ActionRow> {
  const { closedNetwork = requireProject(deps, sourceName).closedNetwork } = request;
  // Said first: every other check would only find the same name in use.
  if (findProject(deps.db, request.name) !== undefined) {
    throw conflict("project_exists", "A project with this name already exists.", {
      name: "This name is taken",
    });
  }
  // To its very end: what has moved is still in both places while the first is being cleared.
  if (findOpenMove(deps.db, sourceName) !== undefined) {
    throw projectMoving(sourceName);
  }
  const sides = sidesOf(deps, sourceName, access === null);
  if (sandbox !== null && sides.length !== 1) {
    throw modelUnfit(sourceName, { problem: sides.length === 0 ? "empty" : "several_servers" });
  }
  const asked = {
    source: sourceName,
    copy: request.name,
    data: request.data,
    ephemeral: request.expiry !== undefined,
    onlyWithRoom: sandbox !== null || request.onlyWithRoom === true,
    sandbox: sandbox !== null,
    // A program has nothing started in production, for a moment either, nor do the steps of a scenario anywhere.
    startsDatabases: access !== null && mayChangeNow(deps, { projectName: sourceName, serviceName: null }),
  };
  const mailboxes = request.holdMail === true ? namesForMailboxes(deps, sourceName, sides.length) : [];
  const parts = await planParts(deps, sides, asked, mailboxes, asker);
  const services = parts.flatMap((part) => part.services);
  for (const { name } of services) {
    assertNameFits(request.name, name);
  }
  assertNamesApart(request.name, services);
  if (services.some(({ reachesServer }) => reachesServer)) {
    if (!access) throw conflict("unsafe_copy", "Unattended copies cannot reach the server.");
    requireToGiveHostAccess(deps, access);
  }
  const open = await openToSource(
    deps,
    sourceName,
    access,
    sides.map(({ node }) => node?.id ?? null),
    { agreed: sandbox !== null },
  );

  const plan: DuplicatePlan = {
    source: sourceName,
    copy: request.name,
    data: request.data,
    deploy: request.deploy,
    holdMail: request.holdMail === true,
    closed: closedNetwork,
    sandbox,
    parts,
    leftOut:
      access === null
        ? listNodeServices(deps.db, { project: sourceName }).map(
            ({ name, nodeName }) => `${name} is on ${nodeName}, and is not copied`,
          )
        : [],
    opened: [],
  };

  const lane = sandbox === null ? undefined : SANDBOX_LANE;
  deps.actions.assertCanEnqueue({ type: duplicateActionType, projectName: request.name, lane });
  const created: ProjectSummary = await createProject(
    deps,
    { name: request.name, expiry: request.expiry, closedNetwork },
    actorEmail,
    // Each server with a part of it was asked. For an empty project, none was.
    { roomChecked: sides.length > 0, sandbox: sandbox?.id },
  );
  try {
    startCopy(deps, plan);
    const own = parts.find(({ side }) => side.node === null);
    if (own !== undefined) {
      await own.side.run(
        "write",
        writingOf(plan, own, access === null),
        quietly(new AbortController().signal),
      );
    }
    plan.opened = await openToCopy(deps, open, created.name, actorEmail);
    const row = deps.actions.enqueue({
      type: duplicateActionType,
      title: `Duplicate ${sourceName} as ${created.name}`,
      projectName: created.name,
      actorEmail,
      lane,
      run: (ctx) => runDuplicate(deps, plan, ctx),
    });
    giveBackWhenOver(deps, plan, row.id);
    return row;
  } catch (error) {
    // The names taken on nodes and what a registry opened go with it.
    deleteProject(deps.db, created.name);
    throw error;
  }
}

/**
 * What there is of a copy that the panel stopped in the middle of. It is never removed, since somebody may be
 * using it. Nobody looks at a sandbox, which goes by itself.
 */
export function whatIsLeftOf(
  deps: Pick<AppDeps, "db">,
  { type, projectName: copy, serviceName, phase }: ActionRow,
): string | null {
  if (type !== duplicateActionType || copy === null || serviceName !== null) {
    return null;
  }
  const project = findProject(deps.db, copy);
  if (project === undefined || project.sandbox !== null) {
    return null;
  }
  return phase === DEPLOY_PHASE
    ? `${copy} is made, but may not all run: deploy what doesn't.`
    : halfMade(copy);
}

const halfMade = (copy: string): string =>
  `${copy} is not complete, and nothing in it was started. Delete it, then make the copy again.`;

/** Gives the copy its variables and its people, and takes the names of what will be made on other servers. */
function startCopy(deps: AppDeps, { source: sourceName, copy, closed, parts }: DuplicatePlan): void {
  const source = requireProject(deps, sourceName);
  const now = new Date(deps.now());
  deps.db.transaction((tx) => {
    updateProjectEnv(tx, copy, source.sealedEnv, source.sealedRetired, now);
    copyMemberships(tx, sourceName, copy, now);
    // Services that call each other from one server to another go on doing so in the copy, unless it is closed.
    if (parts.length > 1 && !closed && isNetworked(tx, sourceName)) {
      setNetworked(tx, copy, true, now);
    }
    for (const { side, services } of parts) {
      if (side.node !== null) {
        for (const { name } of services) {
          reserveName(tx, side.node.id, copy, name, now);
        }
      }
    }
  });
}

const writingOf = ({ source, copy, sandbox }: DuplicatePlan, { services }: Part, unattended: boolean) => ({
  project: source,
  copy,
  services: services.flatMap(({ name, mailbox }) => (mailbox?.isGiven === true ? [] : [name])),
  mailboxes: services.flatMap(({ name, mailbox }) => (mailbox === null ? [] : [{ name, ...mailbox }])),
  unattended,
  sandbox: sandbox?.limits ?? null,
});

/** Gives back the names taken for what a node was to have, but for those it has. */
function giveBack(deps: AppDeps, copy: string, { side: { node }, services }: Part): void {
  if (node !== null) {
    for (const { name } of services) {
      releaseName(deps.db, node.id, copy, name);
    }
    nodesOf(deps).changed();
  }
}

function leaveToNode(deps: AppDeps, copy: string, { side: { node }, services }: Part): void {
  if (node !== null) {
    for (const { name } of services) {
      leaveNameToNode(deps.db, node.id, copy, name, new Date(deps.now()));
    }
  }
}

/**
 * Gives back, once the copy is over, the names of what no node was asked to make. It can fail on another server
 * first, or be cancelled before it begins, and a project that seems to hold services can't be deleted.
 */
function giveBackWhenOver(deps: AppDeps, { copy, parts }: DuplicatePlan, id: string): void {
  const unsubscribe = deps.actions.onFinished((ended) => {
    if (ended.id === id) {
      unsubscribe();
      for (const part of parts.filter(({ asked }) => !asked)) {
        giveBack(deps, copy, part);
      }
    }
  });
}

/** Has a node make its services of the copy, and this panel know of them. */
async function writeOnNode(
  deps: AppDeps,
  plan: DuplicatePlan,
  part: Part,
  ctx: ActionContext,
): Promise<void> {
  const { side, services } = part;
  ctx.log(`Making ${services.map(({ name }) => name).join(", ")} on ${side.label}`);
  try {
    await side.tell();
    ctx.signal.throwIfAborted();
    part.asked = true;
    try {
      // The node goes on to its end whoever waits for it. Cancelled or not, so does this, to know what there is.
      await side.run("write", writingOf(plan, part, false), {
        signal: AbortSignal.timeout(copyTiming.writeMs),
        log: ctx.log,
      });
      await side.read();
    } catch (error) {
      // An answer can be lost, and what it was about be there: the node's list says, now or as soon as it can be had.
      await side.read().then(
        () => giveBack(deps, plan.copy, part),
        () => leaveToNode(deps, plan.copy, part),
      );
      throw error;
    }
  } catch (error) {
    ctx.signal.throwIfAborted();
    throw new Error(
      `The services of the copy could not be made on ${side.label} (${reasonOf(error)}), so nothing was copied.`,
      { cause: error },
    );
  }
  ctx.signal.throwIfAborted();
}

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Has every server take the others' services in, now that all of them are known. The copy goes on without it:
 * the source may do so too.
 */
async function joinServers({ source, copy, parts }: DuplicatePlan, ctx: ActionContext): Promise<void> {
  for (const { side } of parts) {
    try {
      await side.tell();
      await side.run("network", { project: source, copy }, ctx);
    } catch (error) {
      ctx.signal.throwIfAborted();
      ctx.log(`The private network is not in place on ${side.label} yet: ${reasonOf(error)}`);
    }
  }
}

/** Waits until each server finds the databases that the copy has on others: many an app gives up without. */
async function reachDatabases(
  deps: AppDeps,
  { source, copy, parts }: DuplicatePlan,
  left: ReadonlySet<string>,
  ctx: ActionContext,
): Promise<void> {
  const databases = new Set(
    parts.flatMap(({ services }) =>
      services.filter(({ isDatabase, deploy }) => isDatabase && deploy).map(({ name }) => name),
    ),
  );
  const placed = readProject(deps.db, copy).services.filter(({ name }) => databases.has(name));
  for (const { side, services } of parts) {
    const others = placed.flatMap(({ id, name, server, endpoint }) => {
      const port = endpoint?.port ?? null;
      return port === null || server === (side.node?.id ?? null) ? [] : [{ id, name, port }];
    });
    const starts = services.some(({ name, isDatabase, deploy }) => !isDatabase && deploy && !left.has(name));
    if (others.length === 0 || !starts) {
      continue;
    }
    try {
      const { missing } = await side.run("reach", { project: source, copy, services: others }, ctx);
      if (missing.length > 0) {
        ctx.log(`From ${side.label}, nothing answers under the name of ${missing.join(" and ")} yet`);
      }
    } catch (error) {
      ctx.signal.throwIfAborted();
      ctx.log(`Whether ${side.label} reaches the copy's databases could not be told: ${reasonOf(error)}`);
    }
  }
}

/**
 * What is not started by itself, for its copy would work in the source's data: what is given the address of a
 * database, and, without a private network, what may call one on another server by a port published there, as the
 * copy's publish none. The second is only known here, and said in `notes`.
 */
function leftDown(
  { source, parts }: DuplicatePlan,
  networked: boolean,
): { names: Set<string>; notes: string[] } {
  const names = new Set<string>();
  const notes: string[] = [];
  for (const { side, services } of parts) {
    const published = networked
      ? []
      : parts.flatMap((other) =>
          other.side === side
            ? []
            : other.services.flatMap(({ name, published }) =>
                published ? [`${name} on ${other.side.label}`] : [],
              ),
        );
    for (const { name, isDatabase, mailbox, outside } of services) {
      if (isDatabase || mailbox !== null || (!outside && published.length === 0)) {
        continue;
      }
      names.add(name);
      if (!outside) {
        notes.push(
          `${name}: without a private network, it may call ${published.join(" and ")} by a port published there. Its copy would call the one of ${source}, so it is not started by itself`,
        );
      }
    }
  }
  return { names, notes };
}

/**
 * Each service's data goes in through an Action of its own, on the server that runs it. Nothing is deployed
 * until all of it is in, wherever that is.
 */
async function runDuplicate(deps: AppDeps, plan: DuplicatePlan, ctx: ActionContext): Promise<void> {
  const { source, copy, closed, parts } = plan;
  const nodes = parts.filter(({ side }) => side.node !== null);
  const where = nodes.length === 0 ? "" : `, on ${parts.map(({ side }) => side.label).join(" and ")}`;
  ctx.log(`Copying ${source} into ${copy}${where}`);
  if (closed) {
    const apart = parts.length > 1 ? ", nor what the copy has on another server" : "";
    ctx.log(`The network of ${copy} is closed: nothing in it reaches the outside${apart}`);
  }
  // The mailboxes first, so that nothing is sent before them, then databases, wherever they are, since what
  // connects to them comes after.
  const rank = ({ mailbox, isDatabase }: PlannedService) => (mailbox !== null ? 0 : isDatabase ? 1 : 2);
  const steps = parts
    .flatMap(({ side, services }) => services.map((service) => ({ side, service })))
    .sort((a, b) => rank(a.service) - rank(b.service));
  const networked = parts.length > 1 && isNetworked(deps.db, copy);
  const left = leftDown(plan, networked);
  const [known] = steps.flatMap(({ service }) => service.formerNames);
  if (known !== undefined) {
    ctx.log(
      `Inside ${copy}, the names that ${source} calls its services by, such as ${known}, lead to the copy's own`,
    );
  }
  for (const note of [
    ...plan.leftOut,
    ...plan.opened,
    ...steps.flatMap(({ service }) => service.notes),
    ...left.notes,
  ]) {
    ctx.log(note);
  }
  if (plan.data === "none") {
    ctx.log("Configuration only: the copy's databases and volumes start empty.");
  }
  for (const part of nodes) {
    await writeOnNode(deps, plan, part, ctx);
  }
  if (networked) {
    await joinServers(plan, ctx);
  }

  const carrying = steps.filter(
    ({ service }) => service.upload || service.volumes.length > 0 || service.database,
  );
  // Files first, which are quick, then database servers.
  const ordered = [
    ...carrying.filter(({ service }) => !service.database),
    ...carrying.filter(({ service }) => service.database),
  ];
  for (const { side, service } of ordered) {
    ctx.phase(service.database ? "copy-databases" : "copy-volumes");
    await side.run("carry", { project: source, copy, service }, ctx).catch((error: unknown) => {
      ctx.signal.throwIfAborted();
      // A sandbox goes by itself, and nobody is to look at it.
      throw plan.sandbox === null
        ? new Error(`${service.name}: ${reasonOf(error)} ${halfMade(copy)}`, { cause: error })
        : error;
    });
    ctx.log(`${service.name}: data copied`);
  }

  if (!plan.deploy && !plan.holdMail) {
    ctx.log("The copy is ready. Nothing was deployed, as asked.");
    return;
  }
  ctx.phase(DEPLOY_PHASE);
  if (!plan.deploy) {
    for (const { side, service } of steps.filter(({ service }) => service.mailbox !== null)) {
      ctx.log(`Deploying ${service.name}`);
      await side.run("deploy", { project: source, copy, service: service.name }, ctx);
    }
    ctx.log("The copy is ready. Nothing but what holds its mail was deployed, as asked.");
    return;
  }
  let waited = !networked;
  const waiting: string[] = [];
  const up: string[] = [];
  const late: typeof steps = [];
  const deploy = async ({ side, service }: (typeof steps)[number]): Promise<void> => {
    ctx.log(`Deploying ${service.name}`);
    await side.run("deploy", { project: source, copy, service: service.name }, ctx);
    ctx.log(`${service.name} is up`);
    up.push(service.name);
  };
  for (const step of steps) {
    const { service } = step;
    if (!service.deploy) {
      ctx.log(`${service.name} was not running in ${source}, so it is left as it was`);
      continue;
    }
    if (left.names.has(service.name)) {
      ctx.log(`${service.name} is not started: it would work in the data of ${source}, as said above`);
      waiting.push(service.name);
      continue;
    }
    if (!waited && !service.isDatabase && service.mailbox === null) {
      waited = true;
      await reachDatabases(deps, plan, left.names, ctx);
    }
    try {
      await deploy(step);
    } catch (error) {
      // Nothing of a copy works without its databases, nor is started before what holds its mail.
      if (ctx.signal.aborted || service.isDatabase || service.mailbox !== null) {
        throw error;
      }
      ctx.log(`${service.name} does not start yet: ${reasonOf(error)}`);
      late.push(step);
    }
  }
  // Some only start once another one answers, and nothing says which.
  const down: string[] = [];
  for (const step of late) {
    ctx.log(`${step.service.name}: trying again, now that the rest had its turn`);
    await deploy(step).catch((error: unknown) => {
      if (ctx.signal.aborted) {
        throw error;
      }
      down.push(`${step.service.name}: ${reasonOf(error)}`);
    });
  }
  if (down.length > 0) {
    const running = up.length === 0 ? "" : ` ${up.join(", ")} ${up.length === 1 ? "is" : "are"} up.`;
    throw new Error(
      `${copy} is made, with all of its data, but not all of it starts.${running} ${down.join(" ")} Deploy again what is missing once that is put right.`,
    );
  }
  ctx.log(
    waiting.length === 0
      ? `${copy} is ready`
      : `${copy} is ready, but not started: ${waiting.join(", ")}. Say where the copy keeps its data, then deploy, or deploy as it is`,
  );
}
