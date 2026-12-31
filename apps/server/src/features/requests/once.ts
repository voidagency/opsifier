import { REQUEST_KEY_DAYS, requestKey } from "@opsifier/contract";
import type { Context, MiddlewareHandler } from "hono";
import { z } from "zod";
import { toActionEntry } from "../../core/actions";
import type { AppDeps, AppEnv } from "../../core/context";
import { conflict } from "../../core/errors";
import { requestAccess } from "../access/guard";
import { findAction } from "../actions/repo";
import { findBuild, findBuildById, findImage, findImageById } from "../images/repo";
import { nowOf, toBuild } from "../images/view";
import { type PipelineAct, partsOf, pipelineAct } from "../pipeline/calls";
import { answerWith, bodyOf, isDryRun } from "./body";
import { dryRunOf, reasonOf } from "./dry-run";
import { printOf } from "./print";
import { findRequestKey, pruneRequestKeys, type RequestKeyRow, saveRequestKey } from "./repo";

const KEPT_MS = REQUEST_KEY_DAYS * 24 * 60 * 60 * 1000;

const startedBuild = z.looseObject({ number: z.number().int() });
const startedAction = z.looseObject({ id: z.string() });

/** What an accepted request became, by what this server knows it under. Null for one that started nothing. */
async function startedBy(
  deps: Pick<AppDeps, "db">,
  c: Context<AppEnv>,
  act: PipelineAct,
  parts: readonly string[],
): Promise<{ kind: RequestKeyRow["kind"]; subject: string; answer: object } | null> {
  if (c.res.status !== 202) {
    return null;
  }
  const said: unknown = await c.res.clone().json();
  if (act !== "build") {
    const answer = startedAction.parse(said);
    return { kind: "action", subject: answer.id, answer };
  }
  const answer = startedBuild.parse(said);
  const [, projectName = "", , imageName = ""] = parts;
  const image = findImage(deps.db, projectName, imageName);
  const build = image === undefined ? undefined : findBuild(deps.db, image.id, answer.number);
  return build === undefined ? null : { kind: "build", subject: build.id, answer };
}

/** What a request made before has become by now. Null once this server has forgotten it. */
function becameOf(deps: AppDeps, c: Context<AppEnv>, { kind, subject }: RequestKeyRow): object | null {
  if (kind === "action") {
    const action = findAction(deps.db, subject);
    return action === undefined ? null : toActionEntry(action);
  }
  const build = findBuildById(deps.db, subject);
  const image = build === undefined ? undefined : findImageById(deps.db, build.imageId);
  return build === undefined || image === undefined
    ? null
    : toBuild(deps, { build, image }, nowOf(deps, requestAccess(deps, c)));
}

const saysWhen = ({ askedAt }: RequestKeyRow): string => askedAt.toISOString();

/**
 * Answers a request that was made before with what it became, whatever has changed since: nothing is looked at
 * again and nothing starts. It stands before all that could refuse it, so that whoever lost the first answer
 * still gets it. Two that come at once wait for each other.
 */
export function askedOnce(deps: AppDeps): MiddlewareHandler<AppEnv> {
  const underWay = new Map<string, Promise<void>>();

  function answerAgain(c: Context<AppEnv>, before: RequestKeyRow, print: string, dryRun: boolean): Response {
    const refusal =
      before.print === print
        ? null
        : conflict(
            "key_reused",
            `The request key ${before.key} belongs to another request of this project. Choose one for each request.`,
            { requestKey: "Already used for another request" },
            { key: before.key },
          );
    const became = refusal === null ? becameOf(deps, c, before) : null;
    if (dryRun) {
      const known = conflict(
        "already_asked",
        `This was asked for on ${saysWhen(before)}, with the same key: sent again, it is answered with what it became.`,
      );
      return c.json(dryRunOf([], [reasonOf(refusal ?? known)]), 200);
    }
    if (refusal !== null) {
      throw refusal;
    }
    if (became === null) {
      throw conflict(
        "already_asked",
        `This was asked for on ${saysWhen(before)}, and nothing here tells how it ended. Choose another key to ask for it again.`,
        undefined,
        // A build goes by its number, which left with it.
        before.kind === "action" ? { action: before.subject } : undefined,
      );
    }
    // One build can have been asked for with several keys: whoever asks again knows it by theirs.
    const asked = before.kind === "build" ? { requestKey: before.key } : {};
    return c.json({ ...became, ...asked, repeated: true }, 202);
  }

  return async (c, next) => {
    const parts = partsOf(c.req.path);
    const act = parts === null ? null : pipelineAct(c.req.method, parts);
    if (parts === null || act === null) {
      return next();
    }
    const body = await bodyOf(c);
    const key = requestKey.safeParse(body?.requestKey);
    if (body === null || !key.success) {
      return next();
    }
    const [, projectName = ""] = parts;
    const name = JSON.stringify([projectName, key.data]);
    while (underWay.has(name)) {
      await underWay.get(name);
    }
    const print = printOf(parts, body);
    const before = findRequestKey(deps.db, projectName, key.data);
    if (before !== undefined && deps.now() - before.askedAt.getTime() < KEPT_MS) {
      return answerAgain(c, before, print, isDryRun(body));
    }
    if (isDryRun(body)) {
      return next();
    }
    let done = (): void => {};
    underWay.set(
      name,
      new Promise((resolve) => {
        done = resolve;
      }),
    );
    try {
      await next();
      const started = await startedBy(deps, c, act, parts);
      if (started !== null) {
        const { kind, subject, answer } = started;
        const askedAt = new Date(deps.now());
        pruneRequestKeys(deps.db, new Date(askedAt.getTime() - KEPT_MS));
        saveRequestKey(deps.db, { projectName, key: key.data, print, kind, subject, askedAt });
        answerWith(
          c,
          {
            ...answer,
            // The build was told before its key was kept.
            ...(kind === "build" ? { requestKey: key.data } : {}),
            repeated: "repeated" in answer && answer.repeated === true,
          },
          202,
        );
      }
    } finally {
      underWay.delete(name);
      done();
    }
  };
}
