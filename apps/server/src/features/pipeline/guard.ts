import { dryRunAnswer, type PipelineRefusal, pipelineRefusal } from "@opsifier/contract";
import type { Context, MiddlewareHandler } from "hono";
import { z } from "zod";
import { isAtScreen, type Principal } from "../../core/auth";
import type { AppDeps, AppEnv } from "../../core/context";
import { AppError } from "../../core/errors";
import { askable } from "../access/policy";
import { accessOf, canSeeProject } from "../access/rules";
import { findAction } from "../actions/repo";
import { isSafe } from "../nodes/exchange";
import { nodesOf } from "../nodes/manager";
import { answerWith, bodyOf, isDryRun, takesItsOwnName } from "../requests/body";
import { dryRunOf, isForNow, reasonOf } from "../requests/dry-run";
import { findService } from "../services/repo";
import type { ServiceTarget } from "../services/service";
import {
  actRefusals,
  buildRefusals,
  canAsk,
  isPipeline,
  keptFrom,
  noteRefusal,
  notItsOwn,
  sayAct,
  sayChanged,
  underWay,
  whileInUse,
} from "./barrier";
import {
  type Changed,
  changedBy,
  isHarmlessAction,
  isOneOf,
  isPipelineSetting,
  isWayRound,
  type PipelineAct,
  type Program,
  partsOf,
  pipelineAct,
  setsWatch,
  touchesAll,
} from "./calls";
import { environmentsIn, isInUse, servicesKnown } from "./known";
import { findRequestOf } from "./repo";
import { closeRequest, nodeIdOf, openRequest, settleRequests } from "./requests";

type KeyHolder = Extract<Principal, { kind: "token" }>;

const accepted = z.object({ id: z.string() });

/** The Action an accepted request became. Null for any other answer. */
async function actionIn(c: Context<AppEnv>): Promise<string | null> {
  if (c.res.status !== 202) {
    return null;
  }
  const read = accepted.safeParse(await c.res.clone().json());
  return read.success ? read.data.id : null;
}

const refused = z.object({ error: z.object({ code: pipelineRefusal, message: z.string() }) });

/** Why the work itself said no, once it had looked at what else takes part in it. */
async function refusalIn(c: Context<AppEnv>): Promise<{ code: PipelineRefusal; message: string } | null> {
  if (c.res.status !== 403 && c.res.status !== 409) {
    return null;
  }
  const read = refused.safeParse(await c.res.clone().json());
  return read.success ? read.data.error : null;
}

interface Held {
  changed: Changed;
  refusal: AppError;
}

/**
 * Stopping what is under way on something in production changes it as much as starting it did, whichever service it
 * was asked for: a checked deployment has the databases it works with to itself as well.
 */
function heldFromCancelling(
  deps: Pick<AppDeps, "actions" | "config" | "db">,
  principal: Principal,
  program: Program,
  id: string,
): Held | null {
  const action = findAction(deps.db, id);
  if (
    action === undefined ||
    action.projectName === null ||
    isHarmlessAction(action.type) ||
    !canSeeProject(accessOf(deps.db, principal), action.projectName)
  ) {
    return null;
  }
  const { projectName, serviceName } = action;
  for (const changed of [{ projectName, serviceName }, ...deps.actions.neededBy(id)]) {
    const refusal = keptFrom(deps, program, changed);
    if (refusal !== null) {
      return { changed, refusal };
    }
  }
  return null;
}

const forPeopleOnly = (what: string): AppError =>
  new AppError(
    403,
    "browser_required",
    `${what} is decided from the panel's pages or its phone app, not from the command line.`,
  );

/**
 * Stands before every change, on a panel and on its nodes alike. In production a program changes nothing, and
 * a pipeline acts where it was allowed to and nowhere else. A panel refuses before it sends anything to a node,
 * and a node refuses by itself what it was told not to do.
 */
export function guardDelivery(deps: AppDeps): MiddlewareHandler<AppEnv> {
  const isPanel = deps.config.link === null;

  function note(
    principal: Principal,
    what: string,
    changed: Changed | null,
    refusal: Pick<AppError, "code" | "message">,
  ): void {
    noteRefusal(
      deps,
      { by: principal.kind === "token" ? principal.tokenId : principal.sessionId, what, changed },
      refusal,
    );
  }

  /** What a command line is told of a call that is about more than any project. Null for what it may ask. */
  function forItsPerson(method: string, path: string, parts: readonly string[]): AppError | null {
    if (isPanel && isPipelineSetting(method, parts)) {
      return forPeopleOnly("What programs may do");
    }
    const roundOrAll = isWayRound(method, parts)
      ? "What goes round the rules for programs, such as an account or what a server is for,"
      : touchesAll(method, parts)
        ? "What stops or leads elsewhere all that a server runs"
        : null;
    if (roundOrAll === null || !isInUse(deps)) {
      return null;
    }
    const refusal = forPeopleOnly(roundOrAll);
    return askable(method, path) === null ? refusal : canAsk(refusal);
  }

  /** A panel keeps what it lets a pipeline ask for until it knows how it ended. */
  async function follow(
    c: Context<AppEnv>,
    next: () => Promise<void>,
    principal: KeyHolder,
    target: ServiceTarget,
    kind: Exclude<PipelineAct, "build">,
  ): Promise<void> {
    const service = servicesKnown(deps.db, target.projectName).find(
      ({ name }) => name === target.serviceName,
    );
    if (!isPanel || service === undefined) {
      return next();
    }
    const nodeId = nodeIdOf(deps, target);
    const wasThere = nodeId === null || nodesOf(deps).find(nodeId)?.connectedNow === true;
    const id = openRequest(deps, principal, target, { kind, serviceId: service.id, nodeId });
    await next();
    const actionId = await actionIn(c);
    const isLost = nodeId !== null && wasThere && c.res.status >= 500;
    await closeRequest(
      deps,
      id,
      target,
      kind,
      actionId !== null ? { actionId } : isLost ? "unknown" : "refused",
    );
  }

  /** All that holds a pipeline back, what lasts before what is only for now. A node sees to its own part of it. */
  function heldBack(
    principal: KeyHolder,
    target: ServiceTarget,
    kind: PipelineAct,
    deployment: string | undefined,
  ): AppError[] {
    if (kind === "build") {
      return buildRefusals(deps, target.projectName);
    }
    const refusals = actRefusals(deps, target);
    if (!isPanel) {
      return refusals;
    }
    const asked = deployment === undefined ? undefined : findRequestOf(deps.db, deployment);
    const strange =
      kind === "revert" && (asked?.kind !== "deploy" || asked.tokenId !== principal.tokenId)
        ? notItsOwn(target)
        : null;
    const all = [...refusals, strange, underWay(deps, target.projectName)].filter(
      (refusal) => refusal !== null,
    );
    return [...all.filter(({ status }) => status === 403), ...all.filter(({ status }) => status !== 403)];
  }

  /** Tells what a pipeline would do, with all that holds it back for now. It leaves no trace, refused or not. */
  async function tryAct(
    c: Context<AppEnv>,
    next: () => Promise<void>,
    refusals: readonly AppError[],
  ): Promise<void> {
    const lasting = refusals.find(({ status }) => status === 403);
    if (lasting !== undefined) {
      throw lasting;
    }
    await next();
    if (isForNow(c.error)) {
      // It was found on the way, such as a server that is away, and nobody can tell what would be done there.
      answerWith(c, dryRunOf([], [...refusals, c.error].map(reasonOf)), 200);
      return;
    }
    if (c.res.status !== 200 || refusals.length === 0) {
      return;
    }
    const { steps, reasons } = dryRunAnswer.parse(await c.res.json());
    const found = new Set(refusals.map(({ code }) => code));
    const others = reasons.filter(({ code }) => !found.has(code));
    answerWith(c, dryRunOf(steps, [...refusals.map(reasonOf), ...others]), 200);
  }

  /** What a pipeline asks for, once everything that could hold it back was looked at. */
  async function act(
    c: Context<AppEnv>,
    next: () => Promise<void>,
    principal: KeyHolder,
    target: ServiceTarget,
    kind: PipelineAct,
    { deployment, isTrial }: { deployment: string | undefined; isTrial: boolean },
  ): Promise<void> {
    const { projectName, serviceName } = target;
    if (kind !== "build" && !environmentsIn(deps, projectName).has(serviceName)) {
      // Its route says that there is no such service, as it does to anybody.
      return next();
    }
    if (isPanel) {
      await settleRequests(deps, projectName);
    }
    // Nothing is waited for between this and the row that says a deployment is under way: of two that come at once,
    // the second one finds it.
    const refusals = heldBack(principal, target, kind, deployment);
    if (isTrial) {
      return tryAct(c, next, refusals);
    }
    const [refusal] = refusals;
    const changed = kind === "build" ? { projectName, serviceName: null } : target;
    if (refusal !== undefined) {
      note(principal, sayAct(kind, target), changed, refusal);
      throw refusal;
    }
    if (kind === "build") {
      return next();
    }
    const isHere = findService(deps.db, projectName, serviceName) !== undefined;
    await follow(c, next, principal, target, kind);
    const later = isHere ? await refusalIn(c) : null;
    if (later !== null) {
      note(principal, sayAct(kind, target), changed, later);
    }
  }

  /** What holds a program back from a call that is no act of a pipeline. Null when nothing does. */
  function heldFrom(
    principal: Principal,
    program: Program,
    method: string,
    parts: readonly string[],
  ): (Held & { verb: string }) | null {
    if (isOneOf(["POST actions/*/cancel"], method, parts)) {
      const held = heldFromCancelling(deps, principal, program, parts[1] ?? "");
      return held === null ? null : { ...held, verb: "stop what runs on" };
    }
    const changed = changedBy(program, method, parts);
    const refusal = changed === null ? null : keptFrom(deps, program, changed);
    return changed === null || refusal === null ? null : { changed, refusal, verb: "change" };
  }

  return async (c, next) => {
    const principal = c.get("principal");
    const { method, path } = c.req;
    const parts = partsOf(path);
    if (principal === null || parts === null || isSafe(method) || isAtScreen(principal)) {
      return next();
    }
    const program: Program = principal.kind === "token" ? "key" : "command-line";
    const kind = pipelineAct(method, parts);
    const body = kind === null ? null : await bodyOf(c);
    // Nothing is done, so there is nothing to tell anyone but whoever tries it.
    const isTrial = isDryRun(body);
    if (kind !== null && principal.kind === "token" && isPipeline(principal)) {
      const [, projectName = "", , name = "", , deployment] = parts;
      return act(c, next, principal, { projectName, serviceName: name }, kind, { deployment, isTrial });
    }
    const refusal =
      setsWatch(method, parts) && isInUse(deps)
        ? whileInUse(program, "says what is watched for vulnerabilities on all of it")
        : program === "command-line"
          ? forItsPerson(method, path, parts)
          : null;
    if (refusal !== null) {
      note(principal, `call ${method} ${parts.join("/")}`, null, refusal);
      throw refusal;
    }
    if (kind === "build" && takesItsOwnName(body)) {
      return next();
    }
    const held = heldFrom(principal, program, method, parts);
    if (held !== null) {
      if (!isTrial) {
        note(principal, `${held.verb} ${sayChanged(held.changed)}`, held.changed, held.refusal);
      }
      throw held.refusal;
    }
    return next();
  };
}
