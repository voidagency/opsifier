import { createHash } from "node:crypto";
import {
  APPROVAL_HOURS,
  APPROVALS_PAGE_PATH,
  type Approval,
  type ApprovalCall,
  type ApprovalList,
  type ApprovalOutcome,
  type ApprovalStatus,
  type ApprovalWhat,
  type AskApprovalRequest,
  MAX_WAITING_APPROVALS,
} from "@opsifier/contract";
import type { Context } from "hono";
import { nanoid } from "nanoid";
import {
  type Principal,
  requestMeta,
  requirePrincipal,
  requireSessionPrincipal,
  UNKNOWN_IP,
} from "../../core/auth";
import type { ApiApp, AppDeps, AppEnv } from "../../core/context";
import { AppError, badRequest, conflict, errorBody, forbidden, notFound } from "../../core/errors";
import { isPermitted, requireAllButPerson } from "../access/guard";
import { askable } from "../access/policy";
import { type Access, accessOf, findUser } from "../access/rules";
import { assertSameVersion } from "../nodes/exchange";
import { findNodeByName } from "../nodes/repo";
import { emitEvent } from "../notifications/service";
import { getAddressState } from "../opsifier-address/service";
import { cleanText } from "../studio/remarks";
import { AlreadySo, type Asked, catalogue } from "./catalogue";
import {
  type ApprovalRow,
  answerApproval,
  findApproval,
  findToken,
  forgetApprovals,
  insertApproval,
  recentApprovals,
  refreshCalls,
  runningApprovals,
  saveProgress,
  sessionKindOf,
  turnedDownOf,
  waitingApprovals,
  waitingOf,
} from "./repo";

const HOUR_MS = 60 * 60 * 1000;
/** How long an answered request stays listed. The activity log keeps what came of it for good. */
const KEPT_MS = 90 * 24 * HOUR_MS;
const MOST_KEPT = 500;
const LISTED = 100;
const ASKING = { limit: 30, windowMs: HOUR_MS };
/** One thing asked for after another must not call people again and again, until one of them gives in. */
const CALLING = { limit: 10, windowMs: HOUR_MS };
/** After a no, the same thing asked for again waits on its page: nobody is called for it for so long. */
const NO_HOLDS_MS = 24 * HOUR_MS;
/** An answer is kept for whoever asked, unless it is as long as this. */
const MAX_ANSWER_LENGTH = 64 * 1024;

type Caller = Context<AppEnv>;
type Make = (method: string, path: string, body?: unknown) => Promise<ApprovalOutcome>;
/** Whose rights a call is looked at with, and what they can read of the panel. */
type Look = Pick<Asked, "read"> & { deps: AppDeps; access: Access };

/** What the panel's own calls keep of the request they are made for: where it came from, and to what name. */
const AS_IT_CAME = ["host", "user-agent", "x-forwarded-for", "x-forwarded-proto"];

function readAnswer(text: string): unknown {
  try {
    return text === "" ? null : JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * The panel calling itself, for somebody it has recognised: the call goes through every check that theirs
 * would, on this server and on a node, and ends up in the same places. They are looked up for each call: a
 * run of them can take a while.
 */
function callsAs(app: ApiApp, c: Caller, who: () => Principal): Make {
  return async (method, path, body) => {
    const text = body === undefined ? undefined : JSON.stringify(body);
    const headers = new Headers();
    for (const name of AS_IT_CAME) {
      const value = c.req.header(name);
      if (value !== undefined) {
        headers.set(name, value);
      }
    }
    if (text !== undefined) {
      headers.set("content-type", "application/json");
      headers.set("content-length", String(Buffer.byteLength(text)));
    }
    const response = await app.fetch(new Request(new URL(path, c.req.url), { method, headers, body: text }), {
      ...c.env,
      onBehalfOf: who(),
    });
    return { status: response.status, answer: readAnswer(await response.text()) };
  };
}

const failed = ({ status }: ApprovalOutcome) => status < 200 || status >= 400;

/** The error a call was answered with, as this request's own. */
function errorOf({ status, answer }: ApprovalOutcome): AppError {
  const error = (answer as { error?: { code?: string; message?: string } } | null)?.error;
  return new AppError(
    (status >= 400 ? status : 502) as AppError["status"],
    error?.code ?? "unreadable_answer",
    error?.message ?? "The panel could not read what this is about.",
  );
}

/** What the calls of one request are looked at with: each page is read once. */
function lookAs(deps: AppDeps, who: () => Principal, make: Make): Look {
  const pages = new Map<string, Promise<ApprovalOutcome>>();
  return {
    deps,
    access: accessOf(deps.db, who()),
    async read<T>(path: string): Promise<T> {
      const page = pages.get(path) ?? make("GET", path);
      pages.set(path, page);
      const outcome = await page;
      if (failed(outcome) || outcome.answer === null) {
        throw errorOf(outcome);
      }
      return outcome.answer as T;
    },
  };
}

/** A call as it is asked for now, with what it would change. */
async function prepareCall(
  { deps, access, read }: Look,
  {
    method,
    path,
    body,
    what: told,
  }: Pick<ApprovalCall, "method" | "path"> & { body?: unknown; what?: ApprovalWhat },
): Promise<ApprovalCall> {
  const call = askable(method, path);
  if (call === null) {
    throw badRequest(
      "not_askable",
      `${method} ${path} can't be asked for: a person does it signed in, in the panel or after opsifier login --web.`,
    );
  }
  requireAllButPerson(access, method, path);
  const node = call.server === null ? undefined : findNodeByName(deps.db, call.server);
  if (node !== undefined) {
    // It would refuse the call, or the reading of what it is about, without saying that this is why.
    assertSameVersion(deps, node);
  }
  const { body: made, what } = await catalogue[call.kind]({ call, body, told, read });
  return { method, path, body: made ?? null, what, outcome: null };
}

/** Says which of several calls is refused, and names its fields as they were sent. */
function aboutCall(error: unknown, index: number): unknown {
  if (!(error instanceof AppError)) {
    return error;
  }
  const fields =
    error.fields === undefined
      ? undefined
      : Object.fromEntries(
          Object.entries(error.fields).map(([name, message]) => [`calls.${index}.body.${name}`, message]),
        );
  return new AppError(error.status, error.code, error.message, fields, error.headers, {
    ...error.params,
    call: index + 1,
  });
}

async function prepareCalls(look: Look, asked: AskApprovalRequest["calls"]): Promise<ApprovalCall[]> {
  const calls: ApprovalCall[] = [];
  for (const [index, call] of asked.entries()) {
    try {
      calls.push(await prepareCall(look, call));
    } catch (error) {
      throw aboutCall(error, index);
    }
  }
  return calls;
}

/** The calls of a request as they are now. One that can't be made any more stays: making it says why. */
async function asTheyAreNow(look: Look, calls: readonly ApprovalCall[]): Promise<ApprovalCall[]> {
  const now: ApprovalCall[] = [];
  for (const call of calls) {
    try {
      now.push(await prepareCall(look, call));
    } catch (error) {
      if (!(error instanceof AppError)) {
        throw error;
      }
      now.push(call);
    }
  }
  return now;
}

/** Stands for all that a person reads of some calls, and all that is made of them. */
const revisionOf = (calls: readonly ApprovalCall[]): string =>
  createHash("sha256")
    .update(JSON.stringify(calls.map(({ method, path, body, what }) => [method, path, body, what])))
    .digest("base64url")
    .slice(0, 22);

/** Whoever asked, as they stand now. Null once the key or the account is gone, or its time is up. */
function askerOf(deps: AppDeps, row: ApprovalRow): Principal | null {
  const user = findUser(deps.db, row.userId);
  if (user === undefined || user.deactivatedAt !== null) {
    return null;
  }
  if (row.tokenId === null) {
    return { kind: "session", sessionId: "", user };
  }
  const token = findToken(deps.db, row.tokenId);
  if (token === undefined || (token.expiresAt !== null && token.expiresAt.getTime() <= deps.now())) {
    return null;
  }
  return {
    kind: "token",
    tokenId: token.id,
    tokenName: token.name,
    user,
    level: token.level,
    pipeline: token.pipeline,
    projects: token.projects ?? null,
  };
}

function couldStillAsk(deps: AppDeps, row: ApprovalRow): boolean {
  const asker = askerOf(deps, row);
  if (asker === null) {
    return false;
  }
  const access = accessOf(deps.db, asker);
  try {
    for (const { method, path } of row.calls) {
      requireAllButPerson(access, method, path);
    }
    return true;
  } catch (error) {
    if (error instanceof AppError) {
      return false;
    }
    throw error;
  }
}

/** A request ends with its time, and with the key, the account or the rights it was made with. */
function statusNow(deps: AppDeps, row: ApprovalRow): ApprovalStatus {
  if (row.status !== "waiting") {
    return row.status;
  }
  if (row.expiresAt.getTime() <= deps.now()) {
    return "expired";
  }
  return couldStillAsk(deps, row) ? "waiting" : "withdrawn";
}

/** Whether they asked for it: with this very key, or as this account. */
const isTheirs = (row: ApprovalRow, principal: Principal): boolean =>
  principal.kind === "token" ? row.tokenId === principal.tokenId : row.userId === principal.user.id;

/** Whether each of its calls is one this person could make themselves, here and now. */
function couldMake(deps: AppDeps, row: ApprovalRow, principal: Principal): boolean {
  if (principal.kind !== "session") {
    return false;
  }
  const access = accessOf(deps.db, principal);
  return row.calls.every(({ method, path }) => isPermitted(access, method, path));
}

/**
 * A session kept by the command line is one a program can use: it asks, and never answers. Only a person
 * reading the page does.
 */
function isAtScreen(deps: AppDeps, principal: Principal): boolean {
  const kind = principal.kind === "session" ? sessionKindOf(deps.db, principal.sessionId) : undefined;
  return kind === "browser" || kind === "mobile";
}

function toApproval(deps: AppDeps, row: ApprovalRow, principal: Principal): Approval {
  const status = statusNow(deps, row);
  return {
    id: row.id,
    status,
    reason: row.reason,
    calls: row.calls,
    revision: revisionOf(row.calls),
    refusedBefore: row.refusedBefore,
    askedBy: findUser(deps.db, row.userId)?.email ?? "",
    apiKey: row.tokenName,
    address: row.address,
    askedAt: row.askedAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    answeredBy: row.answeredBy,
    answeredAt: row.answeredAt?.toISOString() ?? null,
    comment: row.comment,
    page: `${APPROVALS_PAGE_PATH}/${row.id}`,
    canAnswer: status === "waiting" && isAtScreen(deps, principal) && couldMake(deps, row, principal),
  };
}

function requireVisible(deps: AppDeps, principal: Principal, id: string): ApprovalRow {
  const row = findApproval(deps.db, id);
  if (row === undefined || !(isTheirs(row, principal) || couldMake(deps, row, principal))) {
    throw notFound("This request does not exist.");
  }
  return row;
}

/** Those this caller asked for or could answer. `waitingOnly` is what a page asks again and again. */
export function listApprovals(deps: AppDeps, principal: Principal, waitingOnly = false): ApprovalList {
  const rows = waitingOnly
    ? waitingApprovals(deps.db, new Date(deps.now()))
    : recentApprovals(deps.db, LISTED);
  const approvals = rows
    .filter((row) => isTheirs(row, principal) || couldMake(deps, row, principal))
    .map((row) => toApproval(deps, row, principal));
  return { approvals, waiting: approvals.filter(({ canAnswer }) => canAnswer).length };
}

export const getApproval = (deps: AppDeps, principal: Principal, id: string): Approval =>
  toApproval(deps, requireVisible(deps, principal, id), principal);

const whoAsks = (row: Pick<ApprovalRow, "tokenName">, email: string): string =>
  row.tokenName === null ? email : `The API key ${row.tokenName}`;

async function tellPeople(deps: AppDeps, row: ApprovalRow, email: string): Promise<void> {
  const [first, ...others] = row.calls;
  if (first === undefined) {
    return;
  }
  const { panelUrl } = await getAddressState(deps);
  const page = `${panelUrl ?? ""}${APPROVALS_PAGE_PATH}/${row.id}`;
  emitEvent(deps, {
    id: `approval:${row.id}`,
    name: "approvalAsked",
    title: `${whoAsks(row, email)} asks for an approval: ${first.what.title}${others.length === 0 ? "" : `, and ${others.length} more`}`,
    // Only what the panel wrote: a reason comes from a program, which could put a link to a false panel in it.
    body: [
      ...(others.length === 0 ? [] : row.calls.map(({ what }) => `- ${what.title}`)),
      `Read why, and approve or refuse it within ${APPROVAL_HOURS} hours: ${page}`,
    ].join("\n"),
  });
}

const sameCalls = (one: readonly ApprovalCall[], other: readonly ApprovalCall[]): boolean => {
  const asked = (calls: readonly ApprovalCall[]) =>
    JSON.stringify(calls.map(({ method, path, body }) => [method, path, body]));
  return asked(one) === asked(other);
};

/** Whether people may be called for one more request of this account. It shows in the panel in any case. */
function mayCall(deps: AppDeps, userId: string): boolean {
  try {
    deps.rateLimiter.consume([{ key: `approvals-calling:${userId}`, rule: CALLING }]);
    return true;
  } catch (error) {
    if (error instanceof AppError) {
      return false;
    }
    throw error;
  }
}

/** Records a request. Asking again for what still waits gives the same one back, and calls nobody twice. */
export async function askForApproval(
  deps: AppDeps,
  app: ApiApp,
  c: Caller,
  request: AskApprovalRequest,
): Promise<{ approval: Approval; isNew: boolean }> {
  const principal = requirePrincipal(c);
  const { user } = principal;
  deps.rateLimiter.consume([{ key: `approvals:${user.id}`, rule: ASKING }]);
  const who = () => principal;
  const calls = await prepareCalls(lookAs(deps, who, callsAs(app, c, who)), request.calls);

  const now = deps.now();
  const tokenId = principal.kind === "token" ? principal.tokenId : null;
  const waiting = waitingOf(deps.db, user.id, new Date(now)).filter((row) => couldStillAsk(deps, row));
  const known = waiting.find((row) => row.tokenId === tokenId && sameCalls(row.calls, calls));
  if (known !== undefined) {
    return { approval: toApproval(deps, known, principal), isNew: false };
  }
  if (waiting.length >= MAX_WAITING_APPROVALS) {
    throw conflict(
      "approvals_full",
      `${MAX_WAITING_APPROVALS} requests of this account wait for an answer already.`,
    );
  }
  const turnedDown = turnedDownOf(deps.db, user.id).filter((row) => sameCalls(row.calls, calls));
  const refused = turnedDown.find(({ status }) => status === "refused");
  const wasJustSo = turnedDown.some(({ answeredAt }) => (answeredAt?.getTime() ?? 0) > now - NO_HOLDS_MS);
  forgetApprovals(deps.db, new Date(now), new Date(now - KEPT_MS), MOST_KEPT);
  const { ip } = requestMeta(c, deps.config);
  const row = insertApproval(deps.db, {
    id: nanoid(),
    userId: user.id,
    tokenId,
    tokenName: principal.kind === "token" ? principal.tokenName : null,
    address: ip === UNKNOWN_IP ? null : ip,
    reason: cleanText(request.reason, true),
    calls,
    status: "waiting",
    askedAt: new Date(now),
    expiresAt: new Date(now + APPROVAL_HOURS * HOUR_MS),
    refusedBefore:
      refused === undefined
        ? null
        : {
            by: refused.answeredBy ?? "",
            at: (refused.answeredAt ?? refused.askedAt).toISOString(),
            comment: refused.comment,
          },
  });
  if (!wasJustSo && mayCall(deps, user.id)) {
    void tellPeople(deps, row, user.email).catch((error: unknown) => {
      deps.logger.warn(
        { err: error, approval: row.id },
        "Could not tell anyone about a request for approval",
      );
    });
  }
  return { approval: toApproval(deps, row, principal), isNew: true };
}

const NOT_WAITING: Record<ApprovalStatus, string> = {
  waiting: "This could not be answered. Try again.",
  running: "Somebody has just approved this.",
  done: "Somebody has approved this already.",
  failed: "Somebody has approved this already.",
  refused: "Somebody has refused this already.",
  withdrawn: "This is no longer asked for.",
  expired: "Nobody answered in time: it has to be asked for again.",
};

function notWaiting(status: ApprovalStatus): AppError {
  return conflict("approval_not_waiting", NOT_WAITING[status], undefined, { status });
}

/** The request this person can answer, and themselves. */
function requireAnswerable(deps: AppDeps, c: Caller, id: string) {
  const principal = requireSessionPrincipal(c);
  const row = requireVisible(deps, principal, id);
  if (!isAtScreen(deps, principal)) {
    throw forbidden(
      "browser_required",
      "This is answered in a browser: a program signed in from the command line can't approve what programs ask for.",
    );
  }
  if (!couldMake(deps, row, principal)) {
    throw forbidden("forbidden", "You can't approve this: you couldn't do it yourself.");
  }
  const status = statusNow(deps, row);
  if (status !== "waiting") {
    throw notWaiting(status);
  }
  return { principal, row };
}

/**
 * One call, if it still says what the person read: names can be given to something else while a request
 * waits, and the calls before this one take their time.
 */
async function makeCall(look: Look, call: ApprovalCall, make: Make): Promise<ApprovalOutcome> {
  if (revisionOf([await prepareCall(look, call)]) !== revisionOf([call])) {
    throw conflict(
      "approval_outdated",
      "This would no longer change what was approved, so it was not done. Ask for it again.",
    );
  }
  const { status, answer } = await make(call.method, call.path, call.body ?? undefined);
  return { status, answer: JSON.stringify(answer).length > MAX_ANSWER_LENGTH ? null : answer };
}

/** What came of a call that was not made. */
function outcomeOf(deps: AppDeps, id: string, error: unknown): ApprovalOutcome {
  if (error instanceof AlreadySo) {
    return { status: 204, answer: null };
  }
  if (error instanceof AppError) {
    return {
      status: error.status,
      answer: errorBody(error.code, error.message, error.fields, error.params),
    };
  }
  deps.logger.error({ err: error, approval: id }, "An approved call could not be made");
  return { status: 500, answer: errorBody("internal_error", "Something went wrong on the server.") };
}

/** Its calls, one after the other, up to the first that fails. */
async function makeCalls(
  deps: AppDeps,
  id: string,
  calls: ApprovalCall[],
  who: () => Principal,
  make: Make,
): Promise<void> {
  for (const [index, call] of calls.entries()) {
    let outcome: ApprovalOutcome;
    try {
      outcome = await makeCall(lookAs(deps, who, make), call, make);
    } catch (error) {
      outcome = outcomeOf(deps, id, error);
    }
    calls[index] = { ...call, outcome };
    if (failed(outcome)) {
      saveProgress(deps.db, id, calls, "failed");
      return;
    }
    saveProgress(deps.db, id, calls, index === calls.length - 1 ? "done" : "running");
  }
}

/**
 * Makes the calls that were asked for, as the person who approves them, and says what came of them. Only
 * what they have read: when the calls no longer say the same, the request goes on waiting with what they say
 * now.
 */
export async function approve(
  deps: AppDeps,
  app: ApiApp,
  c: Caller,
  id: string,
  revision: string,
): Promise<Approval> {
  const { principal, row } = requireAnswerable(deps, c, id);
  const asker = findUser(deps.db, row.userId)?.email ?? "";
  const askedBy = row.tokenName === null ? `asked by ${asker}` : `asked by the API key ${row.tokenName}`;
  const who = (): Principal => {
    const user = findUser(deps.db, principal.user.id);
    if (user === undefined || user.deactivatedAt !== null || !isAtScreen(deps, principal)) {
      throw forbidden("forbidden", "Whoever approved this can no longer do it.");
    }
    return { ...principal, user, askedBy };
  };
  const make = callsAs(app, c, who);

  const calls = await asTheyAreNow(lookAs(deps, who, make), row.calls);
  if (revisionOf(calls) !== revision) {
    refreshCalls(deps.db, id, calls, new Date(deps.now()));
    throw conflict(
      "approval_changed",
      "What this would change is no longer the same. Read it again before you approve it.",
    );
  }
  const { email } = principal.user;
  if (!answerApproval(deps.db, id, { status: "running", answeredBy: email, at: new Date(deps.now()) })) {
    throw notWaiting(statusNow(deps, findApproval(deps.db, id) ?? row));
  }
  await makeCalls(deps, id, calls, who, make);
  return getApproval(deps, principal, id);
}

export function refuse(deps: AppDeps, c: Caller, id: string, comment: string | undefined): Approval {
  const { principal, row } = requireAnswerable(deps, c, id);
  const said = comment === undefined ? "" : cleanText(comment, true);
  const answered = answerApproval(deps.db, id, {
    status: "refused",
    answeredBy: principal.user.email,
    at: new Date(deps.now()),
    ...(said === "" ? {} : { comment: said }),
  });
  if (!answered) {
    throw notWaiting(statusNow(deps, findApproval(deps.db, id) ?? row));
  }
  return getApproval(deps, principal, id);
}

/** Whoever asked no longer needs it. */
export function withdraw(deps: AppDeps, principal: Principal, id: string): Approval {
  const row = requireVisible(deps, principal, id);
  if (!isTheirs(row, principal)) {
    throw forbidden("forbidden", "Only whoever asked for this can take it back. You can refuse it.");
  }
  const status = statusNow(deps, row);
  if (
    status !== "waiting" ||
    !answerApproval(deps.db, id, {
      status: "withdrawn",
      answeredBy: principal.user.email,
      at: new Date(deps.now()),
    })
  ) {
    throw notWaiting(status);
  }
  return getApproval(deps, principal, id);
}

/** The panel stopped in the middle of one: what it was doing then may have gone through or not. */
export function concludeInterrupted(deps: AppDeps): void {
  for (const row of runningApprovals(deps.db)) {
    const calls = [...row.calls];
    const index = calls.findIndex(({ outcome }) => outcome === null);
    const call = calls[index];
    if (call !== undefined) {
      const answer = errorBody(
        "approval_interrupted",
        "The panel stopped while it was doing this. The activity log says how far it got.",
      );
      calls[index] = { ...call, outcome: { status: 0, answer } };
    }
    saveProgress(deps.db, row.id, calls, call === undefined ? "done" : "failed");
  }
}
