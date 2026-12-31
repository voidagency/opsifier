import {
  type BuiltRefKind,
  checkedDeployActionType,
  checkedRevertActionType,
  type DeliveryEnvironment,
  deployActionType,
  isDeploymentAction,
  type PipelineRefusal,
  pipelineRefusalActionType,
  pipelineRefusals,
  type QuietHours,
  rollbackActionType,
} from "@opsifier/contract";
import type { EnqueueInput } from "../../core/actions";
import { type ActionSource, currentSource, runAs } from "../../core/actions/source";
import { isAtScreen, type Principal } from "../../core/auth";
import type { AppDeps } from "../../core/context";
import { AppError } from "../../core/errors";
import { findNodeService } from "../nodes/directory";
import { isKeptForPeople } from "../retained-volumes/repo";
import { readProtection } from "../server-purpose/repo";
import { listServiceDomains } from "../service-tabs/domains/repo";
import { findService } from "../services/repo";
import type { ServiceTarget } from "../services/service";
import { type Changed, isHarmlessAction, type PipelineAct, type Program } from "./calls";
import {
  environmentOf,
  environmentsIn,
  isInUse,
  isQuietNow,
  type KnowingDeps,
  keptFromPrograms,
  knownOf,
  productionHostsEverywhere,
} from "./known";
import { findPipelineProject, listActiveIn, listOpenRequests } from "./repo";

export const isPipeline = (principal: Principal | null): boolean =>
  principal?.kind === "token" && principal.pipeline;

const nameOf = ({ projectName, serviceName }: ServiceTarget): string => `${projectName}/${serviceName}`;

export const sayChanged = ({ projectName, serviceName }: Changed): string =>
  serviceName === null ? projectName : nameOf({ projectName, serviceName });

/** 403 for what no pipeline will ever be let do there, 409 for what time or somebody can change. */
const refuse = (status: 403 | 409, code: string, message: string, params: Record<string, string>): AppError =>
  new AppError(status, code, message, undefined, undefined, params);

/** Who still does it, in the words of the program that is refused. */
const forPeople = (
  program: Program,
  code: string,
  why: string,
  what: string,
  params: Record<string, string>,
): AppError =>
  program === "command-line"
    ? refuse(
        403,
        "browser_required",
        `${why}: a person ${what} from the panel's pages or its phone app, not from the command line.`,
        params,
      )
    : refuse(
        403,
        code,
        `${why}: only a person signed in to the panel ${what}, never a program with a key.`,
        params,
      );

function keptRefusal(
  program: Program,
  { projectName, serviceName }: Changed,
  environment: DeliveryEnvironment | null,
): AppError {
  if (serviceName === null) {
    return forPeople(
      program,
      "production",
      `${projectName} has something in production`,
      "adds to it or changes it as a whole",
      { project: projectName },
    );
  }
  const service = `${projectName}/${serviceName}`;
  return environment === "production"
    ? forPeople(program, "production", `${service} is in production`, "changes it", { service })
    : forPeople(
        program,
        "environment_not_set",
        `Nobody has said what ${service} is for, and something else of ${projectName} is in production`,
        "changes it",
        { service },
      );
}

/**
 * Why a program may not change something, on its own or as part of its project. In a project that has something in
 * production, it changes what was declared in staging and nothing else: what nobody has spoken for beside that may
 * well be a part of it. Null for what it may, and for a service that isn't there, which its route says.
 */
export function keptFrom(deps: KnowingDeps, program: Program, changed: Changed): AppError | null {
  const kept = keptFromPrograms(deps, changed.projectName);
  if (kept === null) {
    return null;
  }
  if (changed.serviceName === null) {
    return keptRefusal(program, changed, null);
  }
  const environment = kept.get(changed.serviceName);
  return environment === undefined ? null : keptRefusal(program, changed, environment);
}

/** What a checked deployment works with goes back when it does, is stopped meanwhile, or is what it is judged by. */
const tiedToProduction = (program: Program, target: ServiceTarget): AppError =>
  forPeople(
    program,
    "tied_to_production",
    `${nameOf(target)} is deployed together with a service in production, such as its database, or with one that nobody has declared beside it`,
    "does that",
    { service: nameOf(target) },
  );

function whyRefused(
  code: PipelineRefusal,
  target: ServiceTarget,
  { stopped, quietHours }: { stopped: boolean; quietHours: QuietHours | null },
): AppError {
  const service = nameOf(target);
  switch (code) {
    case "automation_off":
      return refuse(
        409,
        code,
        stopped
          ? `Delivery pipelines are stopped in ${target.projectName} since a version was taken back there. An administrator has to look, and turn them on again.`
          : `Delivery pipelines are off in ${target.projectName}. An administrator turns them on, for the panel and for the project.`,
        { project: target.projectName },
      );
    case "environment_not_set":
      return refuse(
        403,
        code,
        `Nobody has said what ${service} is for, so no pipeline touches it. An administrator declares its environment in the settings of its project.`,
        { service },
      );
    case "production":
      return keptRefusal("key", target, "production");
    case "server_in_production":
      return refuse(
        403,
        code,
        `${service} runs on a server that is in production, where no pipeline touches anything.`,
        { service },
      );
    case "production_address":
      return refuse(
        403,
        code,
        `${service} answers where its project does in production, or a service it is deployed with does. No pipeline touches it.`,
        { service },
      );
    case "tied_to_production":
      return tiedToProduction("key", target);
    case "quiet_hours":
      return refuse(
        409,
        code,
        `People may be at work on ${service} now: a pipeline puts nothing in place there, and takes nothing back, from ${quietHours?.from} to ${quietHours?.to} (${quietHours?.timeZone}).`,
        {
          service,
          from: quietHours?.from ?? "",
          to: quietHours?.to ?? "",
          timeZone: quietHours?.timeZone ?? "",
        },
      );
    case "deployment_under_way":
      return refuse(409, code, `Something else of ${target.projectName} is being deployed.`, { service });
    case "server_unreachable":
      return refuse(409, code, `The server ${service} runs on does not answer.`, { service });
  }
}

interface Address {
  host: string;
  wildcard: boolean;
}

/** Whether visitors of an address get to that name, which stands for all those under a host as `*.host`. */
const leadsTo = ({ host, wildcard }: Address, name: string): boolean =>
  host === name || (wildcard && name.endsWith(`.${host}`));

/** The same, or the other way round: some of the visitors of that name get to the address from now on. */
const overlaps = (address: Address, name: string): boolean =>
  leadsTo(address, name) || (name.startsWith("*.") && address.host.endsWith(name.slice(1)));

interface Placed {
  id: string | null;
  addresses: readonly Address[];
  /** Whether it runs on this very server, which then knows what the server itself is for. */
  here: boolean;
}

/** A service wherever it runs, as far as this server knows. Null for one it has never heard of. */
function placeOf(deps: KnowingDeps, target: ServiceTarget): Placed | null {
  const own = findService(deps.db, target.projectName, target.serviceName);
  if (own !== undefined) {
    const addresses = listServiceDomains(deps.db, target.projectName, target.serviceName);
    return { id: own.id, addresses, here: true };
  }
  const there = findNodeService(deps.db, target.projectName, target.serviceName);
  return there === undefined ? null : { id: there.serviceId, addresses: there.routes, here: false };
}

export interface Asked {
  /** The other services of the project that take part: databases, what works in them, sites that judge. */
  companions?: readonly string[];
  /** What was accepted goes on, though the panel stopped the pipelines of the project since. */
  accepted?: boolean;
}

/**
 * All that keeps a pipeline from acting on a service at this moment, the most serious first. It is worked out
 * on the server that has the service, which knows all of it, and before that on the panel, for what it knows.
 */
export function refusalsOf(
  deps: KnowingDeps & Pick<AppDeps, "now">,
  target: ServiceTarget,
  { companions = [], accepted = false }: Asked = {},
): PipelineRefusal[] {
  const known = knownOf(deps, target.projectName);
  const place = placeOf(deps, target);
  const environment = environmentOf(deps, target.projectName, place?.id ?? null);
  const kept = keptFromPrograms(deps, target.projectName);
  // One that is in production itself is refused for that already.
  const addresses = [target.serviceName, ...companions]
    .filter((serviceName) => kept?.get(serviceName) !== "production")
    .flatMap((serviceName) => placeOf(deps, { ...target, serviceName })?.addresses ?? []);
  const holds: Record<PipelineRefusal, boolean> = {
    production: environment === "production",
    environment_not_set: environment === null,
    server_in_production: place?.here === true && readProtection(deps.db).purpose === "production",
    production_address: known.productionHosts.some((host) =>
      addresses.some((address) => leadsTo(address, host)),
    ),
    tied_to_production: kept !== null && companions.some((name) => kept.has(name)),
    automation_off: !known.on || (known.stopped && !accepted),
    quiet_hours: isQuietNow(deps, known.quietHours),
    // What only the panel can tell, and only before it asks for one more.
    deployment_under_way: false,
    server_unreachable: false,
  };
  return pipelineRefusals.filter((code) => holds[code]);
}

/** What two servers say of the same service, each of what it knows. */
export const allRefusals = (...said: readonly (readonly PipelineRefusal[])[]): PipelineRefusal[] =>
  pipelineRefusals.filter((code) => said.some((codes) => codes.includes(code)));

/**
 * An image is not put in place anywhere by being built, and one a pipeline asks for takes a name that no other has
 * (`assertBuildsCommit`): only the switches hold it back, beside something in production too.
 */
export const buildRefusals = (deps: KnowingDeps, projectName: string): AppError[] => {
  const known = knownOf(deps, projectName);
  return known.on && !known.stopped
    ? []
    : [whyRefused("automation_off", { projectName, serviceName: "" }, known)];
};

/** Each of the reasons, in words. What lasts comes before what is only for now. */
export function actRefusals(
  deps: KnowingDeps & Pick<AppDeps, "now">,
  target: ServiceTarget,
  asked: Asked = {},
): AppError[] {
  const known = knownOf(deps, target.projectName);
  return refusalsOf(deps, target, asked).map((code) => whyRefused(code, target, known));
}

/** A pipeline cleans up after itself, and leaves to people what people or another program did. */
export const notItsOwn = (target: ServiceTarget): AppError =>
  refuse(
    403,
    "not_its_own",
    `This deployment of ${nameOf(target)} was not asked for with this key: a pipeline only takes back what it put in place itself.`,
    { service: nameOf(target) },
  );

const WAITS_FOR = [deployActionType, rollbackActionType, checkedDeployActionType, checkedRevertActionType];

/**
 * On a panel: one version at a time in a project, whoever puts it in place and on whichever server. What a site
 * shows while another one changes says nothing of either. What is in production is apart.
 */
export function underWay(deps: KnowingDeps, projectName: string): AppError | null {
  const since = findPipelineProject(deps.db, projectName)?.changedAt ?? null;
  // Somebody who turned them on again since goes on without the answer that never came.
  const asked = listOpenRequests(deps.db, projectName).find(
    ({ actionId, askedAt }) => actionId !== null || since === null || askedAt >= since,
  );
  const environments = environmentsIn(deps, projectName);
  const found =
    asked ??
    listActiveIn(deps.db, projectName, WAITS_FOR)
      .filter(({ serviceName }) => serviceName !== null && environments.get(serviceName) !== "production")
      .map(({ id, serviceName }) => ({ serviceName: serviceName ?? "", actionId: id }))[0];
  if (found === undefined) {
    return null;
  }
  const { serviceName, actionId } = found;
  const service = nameOf({ projectName, serviceName });
  return refuse(
    409,
    "deployment_under_way",
    `${service} is being deployed: a pipeline puts one version at a time in place in a project. Ask again once it is done.`,
    { service, ...(actionId === null ? {} : { action: actionId }) },
  );
}

/**
 * For a checked deployment itself, when it is asked for and again when its turn comes: a service can be put in
 * production, and a switch turned off, while it waits. People go through, and any program is kept from what
 * its deployment would do to a service in production beside it.
 */
export function assertProgramMay(
  deps: KnowingDeps & Pick<AppDeps, "now">,
  principal: Principal,
  target: ServiceTarget,
  asked: Asked = {},
): void {
  if (isPipeline(principal)) {
    const [refusal] = actRefusals(deps, target, asked);
    if (refusal !== undefined) {
      throw refusal;
    }
    return;
  }
  const kept = isAtScreen(principal) ? null : keptFromPrograms(deps, target.projectName);
  if (kept !== null && (asked.companions ?? []).some((name) => kept.has(name))) {
    throw tiedToProduction(principal.kind === "token" ? "key" : "command-line", target);
  }
}

/**
 * A pipeline takes what the project is set to: which version runs, and what a version is called, is for the
 * people who work on it to say. Each field it may not fill in is given with what was asked.
 */
export function assertTakesWhatIsSet(principal: Principal, asked: Readonly<Record<string, unknown>>): void {
  const [field] = isPipeline(principal)
    ? Object.keys(asked).filter((name) => asked[name] !== undefined && asked[name] !== false)
    : [];
  if (field !== undefined) {
    throw refuse(403, "pipeline_key", `The key of a delivery pipeline can't choose ${field}.`, { field });
  }
}

/**
 * What a branch or a tag makes takes the names that the rules of its image give, such as `latest`, from whichever
 * image had them, and what runs may be set to one of them. A commit takes nothing from any other.
 */
export function assertBuildsCommit(principal: Principal, kind: BuiltRefKind): void {
  if (isPipeline(principal) && kind !== "commit") {
    throw refuse(
      403,
      "pipeline_key",
      `The key of a delivery pipeline builds a commit, whose image takes a name of its own, and not a ${kind}, whose image takes over names that others may be set to.`,
      { field: "ref" },
    );
  }
}

const PROGRAMS = new Set(["api_key", "trigger", "webhook"]);

/** Whoever is behind what is going on, though the panel goes on with it for them. */
const askerNow = (): ActionSource | undefined => {
  const source = currentSource();
  return source?.onBehalfOf ?? source;
};

/** Which kind of program asked for what is going on. Null for a person, and for what the panel does by itself. */
function programNow(): Program | null {
  const asker = askerNow();
  if (asker?.origin === "session") {
    return asker.commandLine === true ? "command-line" : null;
  }
  return PROGRAMS.has(asker?.origin ?? "") ? "key" : null;
}

/**
 * The last of the doors, which every Action goes through whatever asked for it, when it is asked for and again when
 * its turn comes: a push to a repository changes nothing in production either, nor does what a key asked for before
 * somebody said that it is. What the panel does by itself, such as bringing a service to another server, is not a
 * program's doing.
 */
export function holdProduction(deps: HoldingDeps): void {
  type Asked = Pick<EnqueueInput, "type" | "projectName" | "serviceName">;
  const hold = ({ type, projectName, serviceName }: Asked): AppError | null => {
    const program = programNow();
    return program === null || projectName === undefined || isHarmlessAction(type)
      ? null
      : keptFrom(deps, program, { projectName, serviceName: serviceName ?? null });
  };
  deps.actions.refuseWith((asked) => {
    const refusal = hold(asked);
    if (refusal !== null) {
      const { projectName = "", serviceName = null } = asked;
      const changed = { projectName, serviceName };
      noteNow(
        deps,
        `${isDeploymentAction(asked.type) ? "deploy" : "change"} ${sayChanged(changed)}`,
        changed,
        refusal,
      );
    }
    return refusal;
  });
  // The Action itself says why it was not done.
  deps.actions.refuseStartWith(hold);
}

type HoldingDeps = KnowingDeps & Pick<AppDeps, "actions" | "now">;

/** Writes down what kept a program from something, in the name it goes by in what is going on. */
function noteNow(deps: HoldingDeps, what: string, changed: Changed | null, refusal: AppError): void {
  const asker = askerNow() ?? { origin: "system" };
  runAs(asker, () =>
    noteRefusal(deps, { by: `${asker.origin} ${asker.detail ?? ""}`, what, changed }, refusal),
  );
}

/**
 * For what a call changes beside what its address names: a project it brings something into, a service it takes the
 * place of or opens to visitors. It is asked where that is done, on a panel and on its nodes alike. People go through,
 * and so does what the panel does by itself.
 */
export function assertProgramMayChange(
  deps: HoldingDeps,
  changed: Changed,
  /** Whether a person can be asked for this very call. */
  { askable = false }: { askable?: boolean } = {},
): void {
  const refusal = keptNow(deps, changed);
  if (refusal !== null) {
    noteNow(deps, `change ${sayChanged(changed)}`, changed, refusal);
    throw askable ? canAsk(refusal) : refusal;
  }
}

/** Why whoever asks for what is going on may not change this. Null for a person, and for what a program may. */
function keptNow(deps: KnowingDeps, changed: Changed): AppError | null {
  const program = programNow();
  return program === null ? null : keptFrom(deps, program, changed);
}

/** The same without a word, for what is only done on the way when it can be. */
export const mayChangeNow = (deps: KnowingDeps, changed: Changed): boolean => keptNow(deps, changed) === null;

/** The same refusal, with the way out: whoever is refused can ask a person to approve that very call. */
export const canAsk = ({ status, code, message, params }: AppError): AppError =>
  new AppError(status, code, message, undefined, undefined, { ...params, askable: "yes" });

/** Told of what holds in every project for as long as the panel is in use, though no project is named. */
export const whileInUse = (program: Program, what: string): AppError =>
  forPeople(
    program,
    "person_required",
    "This panel has something in production, or lets delivery pipelines act",
    what,
    {},
  );

/**
 * From inside a service that has a folder of the server, or its Docker, all that runs there can be changed. Once
 * something is in production, or pipelines may act, only a person gives that to a service.
 */
export function assertProgramMayOpenServer(deps: HoldingDeps): void {
  const program = programNow();
  if (program !== null && isInUse(deps)) {
    const refusal = whileInUse(program, "gives a service access to the server");
    noteNow(deps, "give a service access to the server", null, refusal);
    throw refusal;
  }
}

/**
 * What a service that programs were kept from left behind is still what it was: they delete none of it, and give no
 * other service its name, which would take it up.
 */
export function assertProgramMayTouchKept(deps: HoldingDeps, target: ServiceTarget): void {
  const program = programNow();
  if (program === null || !isKeptForPeople(deps.db, target)) {
    return;
  }
  const service = nameOf(target);
  const refusal = forPeople(
    program,
    "production",
    `What ${service} left behind was in production`,
    "deletes it, or gives another service that name",
    { service },
  );
  noteNow(deps, `touch what ${service} left behind`, target, refusal);
  throw refusal;
}

/** For names that are about to lead somewhere else: the visitors of what is in production go where people send them. */
export function assertProgramMayLead(deps: HoldingDeps, names: readonly string[]): void {
  const program = programNow();
  if (program === null) {
    return;
  }
  const live = productionHostsEverywhere(deps.db);
  const led = names.find((name) => {
    const wildcard = name.startsWith("*.");
    return live.some((host) => overlaps({ host: wildcard ? name.slice(2) : name, wildcard }, host));
  });
  if (led !== undefined) {
    const refusal = forPeople(
      program,
      "production_address",
      `Something in production answers at ${led}`,
      "leads that name to another server",
      { host: led },
    );
    noteNow(deps, `lead ${led} to another server`, null, refusal);
    throw refusal;
  }
}

/**
 * A program gives no address to a service where its project answers in production, be it one path of it: visitors
 * of the live site would get what it put there. A person does, who knows of both.
 */
export function assertProgramMayTake(deps: HoldingDeps, target: ServiceTarget, address: Address): void {
  const program = programNow();
  if (program === null) {
    return;
  }
  const { hasProduction, productionHosts } = knownOf(deps, target.projectName);
  if (hasProduction && productionHosts.some((name) => overlaps(address, name))) {
    const refusal = forPeople(
      program,
      "production_address",
      `${target.projectName} answers at ${address.host} in production`,
      "gives that address to another service",
      { service: nameOf(target), host: address.host },
    );
    noteNow(deps, `give ${address.host} to ${nameOf(target)}`, target, refusal);
    throw refusal;
  }
}

/** Nobody is there to read what the address of a trigger is answered: the activity says it. */
export function refuseTrigger(
  deps: Pick<AppDeps, "actions" | "db" | "now">,
  target: ServiceTarget,
  by: string,
  refusal: AppError,
): AppError {
  noteRefusal(
    deps,
    { by: `${by} ${nameOf(target)}`, what: `deploy ${nameOf(target)}`, changed: target },
    refusal,
  );
  return refusal;
}

/** The same refusal of the same program is written down once an hour: one that insists fills nothing. */
const REPEATED_MS = 60 * 60 * 1000;
const told = new WeakMap<Pick<AppDeps, "db">, Map<string, number>>();

export interface Refused {
  /** What tells one program from another, and is never shown. */
  by: string;
  /** What it was about to do, in a few words that go after a verb. */
  what: string;
  /** Null for what is about no project. */
  changed: Changed | null;
}

/** Writes in the activity that a program was told no, and why. */
export function noteRefusal(
  deps: Pick<AppDeps, "actions" | "db" | "now">,
  { by, what, changed }: Refused,
  refusal: Pick<AppError, "code" | "message">,
): void {
  const known = told.get(deps) ?? new Map<string, number>();
  told.set(deps, known);
  const now = deps.now();
  for (const [key, at] of known) {
    if (now - at >= REPEATED_MS) {
      known.delete(key);
    }
  }
  const key = JSON.stringify([by, what, refusal.code]);
  if (known.has(key)) {
    return;
  }
  known.set(key, now);
  deps.actions.record({
    type: pipelineRefusalActionType,
    title: `Refuse to ${what}`,
    status: "failed",
    error: refusal.message,
    projectName: changed?.projectName,
    serviceName: changed?.serviceName ?? undefined,
  });
}

const ACTS: Record<PipelineAct, string> = {
  build: "build an image of",
  deploy: "deploy",
  revert: "take back a version of",
};

export const sayAct = (act: PipelineAct, { projectName, serviceName }: ServiceTarget): string =>
  act === "build" ? `${ACTS.build} ${projectName}` : `${ACTS[act]} ${projectName}/${serviceName}`;
