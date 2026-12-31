import { ClientError, type ServiceRef } from "@opsifier/client";
import {
  type CheckedDatabase,
  type CheckedDeploy,
  type CheckedDeployDetail,
  type CheckedDeploysDocument,
  type CheckedPage,
  type CheckedScript,
  mayLackScript,
  type PageProblem,
} from "@opsifier/contract";
import { formatTime, renderTable } from "./format";
import type { MessageKey } from "./messages";
import { dryRunResult, isDryRun, requestKeyOf, requestOptions } from "./requests";
import {
  type CommandContext,
  type CommandResult,
  confirmValue,
  label,
  type OptionSpec,
  orMissing,
  positiveInteger,
  queued,
  started,
  textFlag,
  usage,
} from "./shared";
import { durationText, endedAction, followAction } from "./wait";

/** A deployment that proves itself: its pages before and after, and all of it undone when one got worse. */

export const checkOptions: Record<string, OptionSpec> = {
  check: { type: "boolean", description: "flag.check" },
  tag: { type: "string", description: "flag.tag" },
  image: { type: "string", description: "flag.image" },
  build: { type: "string", description: "flag.build" },
  ...requestOptions,
  detach: { type: "boolean", short: "d", description: "flag.detachCheck" },
};

/** What a plain deployment does without. */
const WITH_CHECK = Object.keys(checkOptions).filter((name) => name !== "check");

/** Means nothing on a plain deployment: saying so beats deploying something else than what was asked. */
export function assertPlainDeploy({ flags, t }: CommandContext): void {
  const alone = WITH_CHECK.find((name) => flags[name] !== undefined);
  if (alone !== undefined) {
    throw usage(t("usage.withCheck", { flag: `--${alone}` }));
  }
}

/** Why it ended as it did, then what runs now. */
function summaryOf({ t }: CommandContext, deploy: CheckedDeploy): string {
  const { status, reason, pages, previousRelease, databases } = deploy;
  const withData = status === "reverted" && databases.some(({ restored }) => restored);
  // It was on its way back when the panel stopped, which is not the same as nobody having looked at it.
  const halfWay = status === "interrupted" && reason !== null;
  const outcome = withData ? "revertedWithData" : halfWay ? "halfWay" : status;
  return [
    ...(reason === null
      ? []
      : [t(`checked.reason.${reason}`, { worse: pages.worse, total: pages.compared })]),
    t(`checked.outcome.${outcome}`, { number: previousRelease ?? "-", total: pages.compared }),
  ].join(" ");
}

interface FoundPage {
  name: string;
  state: "worse" | "unseen" | "held";
  /** What is worse than before, each said once whichever the screen. */
  changes: string[];
}

/** Something a page asked for and did not get. It is only a warning, until that is what got worse. */
const isFailedRequest = ({ code, status }: PageProblem): boolean =>
  code === "request-failed" || (code === "request-status" && (status ?? 0) >= 500);

function changesOf({ t }: CommandContext, { before, after, worse }: CheckedPage): string[] {
  const known = new Set(before.problems.map(({ code, url, status }) => JSON.stringify([code, url, status])));
  return [
    ...worse.map((code) =>
      t(`checked.worse.${code}`, {
        url: after?.url ?? "-",
        before: before.words ?? "-",
        after: after?.words ?? "-",
      }),
    ),
    ...(worse.length === 0 ? [] : (after?.problems ?? []))
      .filter(
        (problem) =>
          problem.level === "error" || (worse.includes("failing-requests") && isFailedRequest(problem)),
      )
      .filter(({ code, url, status }) => !known.has(JSON.stringify([code, url, status])))
      .map(({ code, detail, status, url }) =>
        [
          t(`tests.problem.${code}`, { detail: detail ?? "", status: status ?? "" }),
          ...(url === null ? [] : [url]),
        ].join(" · "),
      ),
  ];
}

/** The pages in the order the panel gives them, those that got worse first. */
function pagesOf(context: CommandContext, service: string, views: readonly CheckedPage[]): FoundPage[] {
  const pages = new Map<string, FoundPage>();
  for (const view of views) {
    const name = view.service === service ? view.path : `${view.service} ${view.path}`;
    const page = pages.get(name) ?? { name, state: "held", changes: [] };
    pages.set(name, {
      name,
      state:
        view.worse.length > 0 || page.state === "worse"
          ? "worse"
          : view.after === null
            ? "unseen"
            : page.state,
      changes: [...new Set([...page.changes, ...changesOf(context, view)])],
    });
  }
  return [...pages.values()];
}

function pagesText(context: CommandContext, pages: readonly FoundPage[]): string {
  const { t } = context;
  return renderTable(
    [t("col.state"), t("col.page"), t("col.change")],
    pages.flatMap(({ name, state, changes: [first = "-", ...others] }) => [
      [t(`checked.page.${state}`), name, first],
      ...others.map((other) => ["", "", other]),
    ]),
  );
}

function databaseText({ t }: CommandContext, database: CheckedDatabase): string {
  const { service, databaseName, skipped, restored } = database;
  const name = databaseName === null ? service : `${service}/${databaseName}`;
  return t(`checked.database.${skipped ?? (restored ? "restored" : "copied")}`, { name });
}

const SCRIPT_ENDS = ["succeeded", "failed", "timed_out", "cancelled", "skipped"] as const;

function scriptText({ t }: CommandContext, { name, status, during }: CheckedScript): string {
  const end = SCRIPT_ENDS.find((known) => known === status) ?? "other";
  return [
    `${name} ${t(`checked.script.${end}`)}`,
    ...(during === "undo" ? [t("checked.script.undo")] : []),
  ].join(" ");
}

/** The databases that go back if it is undone now. */
const databasesToPutBack = ({ databases }: CheckedDeploy): string[] => [
  ...new Set(
    databases
      .filter(({ backupId, restored }) => backupId !== null && !restored)
      .map(({ service }) => service),
  ),
];

function detailText(context: CommandContext, target: ServiceRef, deploy: CheckedDeployDetail): string {
  const { t, styles } = context;
  const { status, release, previousRelease, image, databases, scripts } = deploy;
  // An older panel says nothing of it.
  const shown = deploy.stillShown ?? [];
  const pages = pagesOf(context, target.service, deploy.views);
  const blocks = [
    [
      t("checked.heading", {
        target: label(target),
        date: formatTime(deploy.startedAt),
        status: t(`checked.status.${status}`),
        duration: durationText(deploy.startedAt, deploy.finishedAt),
      }),
      summaryOf(context, deploy),
      ...(deploy.detail === null ? [] : [deploy.detail]),
      ...(release === null
        ? []
        : [t("checked.version", { number: release, from: previousRelease ?? "-", image: image ?? "-" })]),
      ...(deploy.simulated ? [styles.dim(t("simulated"))] : []),
    ],
    pages.length === 0 ? [] : [pagesText(context, pages)],
    [
      ...(deploy.stillWorse.length === 0
        ? []
        : [t("checked.still", { pages: deploy.stillWorse.join(", ") })]),
      ...(shown.length === 0 ? [] : [t("checked.shown", { pages: shown.join(", ") })]),
      ...(databases.length === 0
        ? []
        : [t("checked.databases", { list: databases.map((one) => databaseText(context, one)).join(", ") })]),
      ...(scripts.length === 0
        ? []
        : [t("checked.scripts", { list: scripts.map((one) => scriptText(context, one)).join(", ") })]),
    ],
    mayLackScript(deploy) ? [t("checked.lacksScript", { target: label(target) })] : [],
    deploy.canRevert ? [styles.dim(t("checked.nextUndo", { target: label(target) }))] : [],
  ];
  return blocks
    .map((lines) => lines.join("\n"))
    .filter((block) => block !== "")
    .join("\n\n");
}

/** What ends the command when the new version is not known to be a good one. */
function failureOf(context: CommandContext, target: string, deploy: CheckedDeploy): string {
  const ends: Partial<Record<CheckedDeploy["status"], MessageKey>> = {
    failed: "checked.notDeployed",
    stuck: "checked.notUndone",
    // One that was cut on its way back has a reason, and is not the version that stays.
    ...(deploy.reason === null ? { interrupted: "checked.notChecked" } : {}),
  };
  const key = ends[deploy.status] ?? "checked.notKept";
  return context.t(key, { target, reason: summaryOf(context, deploy) });
}

/**
 * Deploys, follows it, and gives what the pages were before and after. One that did not stay is a result
 * like another, printed the same way: it ends the command with exit code 1, under a code of its own.
 */
export async function deployChecked(context: CommandContext, target: ServiceRef): Promise<CommandResult> {
  const { api, flags, mode, t } = context;
  const [tag, image, build] = ["tag", "image", "build"].map((name) => textFlag(context, name));
  if ((image === undefined) !== (build === undefined) || (image !== undefined && tag !== undefined)) {
    throw usage(t("usage.imageAndBuild"));
  }
  const request = {
    ...(tag === undefined ? {} : { tag }),
    ...(image === undefined || build === undefined ? {} : { image, build: positiveInteger(context, build) }),
    ...(flags.force === true ? { force: true } : {}),
    ...requestKeyOf(context),
  };
  if (isDryRun(context)) {
    return dryRunResult(context, await api.checkedDeploys.tryOut(target, request));
  }
  const action = await api.checkedDeploys.start(target, request);
  const name = label(target);
  if (flags.detach === true) {
    return queued(context, action, "checked.queued", name);
  }
  const ended = await followAction(context, action, name);
  const deploy = await orMissing(api.checkedDeploys.read(target, action.id));
  if (deploy === undefined) {
    return endedAction(context, ended, name);
  }
  const result = { data: deploy, text: () => detailText(context, target, deploy) };
  if (deploy.status === "kept") {
    return result;
  }
  context.print(mode === "json" ? JSON.stringify(deploy, null, 2) : `\n${result.text()}`);
  throw new ClientError("checked_deploy_not_kept", failureOf(context, name, deploy));
}

function listText(context: CommandContext, target: ServiceRef, { items }: CheckedDeploysDocument): string {
  const { t } = context;
  if (items.length === 0) {
    return t("checked.none", { target: label(target) });
  }
  return renderTable(
    [
      t("col.started"),
      t("col.result"),
      t("col.image"),
      t("col.worsePages"),
      t("col.duration"),
      t("col.action"),
    ],
    items.map((deploy) => [
      formatTime(deploy.startedAt),
      t(`checked.status.${deploy.status}`),
      deploy.image ?? "-",
      `${deploy.pages.worse}/${deploy.pages.compared}`,
      durationText(deploy.startedAt, deploy.finishedAt),
      deploy.id,
    ]),
  );
}

/** Those the panel keeps, the newest, or one of them in full. */
export async function checkedDeployments(
  context: CommandContext,
  target: ServiceRef,
  id: string | undefined,
): Promise<CommandResult> {
  const { checkedDeploys } = context.api;
  if (id !== undefined) {
    const deploy = await checkedDeploys.read(target, id);
    return { data: deploy, text: () => detailText(context, target, deploy) };
  }
  const document = await checkedDeploys.list(target);
  return { data: document, text: () => listText(context, target, document) };
}

/**
 * The deployment that was taken back with the very key of this request, whose answer was lost or is wanted again.
 * A panel tells it of the right one only, and that the key is taken of any other. Trying it starts nothing.
 */
async function takenBackWith(
  { api }: CommandContext,
  target: ServiceRef,
  items: readonly CheckedDeploy[],
  asked: { requestKey?: string },
): Promise<CheckedDeploy | undefined> {
  if (asked.requestKey === undefined) {
    return undefined;
  }
  for (const item of items) {
    const said = await api.checkedDeploys.tryRevert(target, item.id, asked).catch((error: unknown) => {
      // It can't be taken back by whoever asks, so it was not with this key.
      if (error instanceof ClientError && (error.status === 403 || error.status === 404)) {
        return undefined;
      }
      throw error;
    });
    const codes = said?.reasons.map(({ code }) => code) ?? [];
    if (codes.includes("already_asked")) {
      return item;
    }
    if (!codes.includes("key_reused")) {
      return undefined;
    }
  }
  return undefined;
}

/** Goes back to before the last one: its databases as they were, then the version from before. */
export async function undoChecked(context: CommandContext, target: ServiceRef): Promise<CommandResult> {
  const { api, t } = context;
  const name = label(target);
  const { items, databases: known } = await api.checkedDeploys.list(target);
  const last = items.find(({ canRevert }) => canRevert);
  const asked = requestKeyOf(context);
  const before = await takenBackWith(
    context,
    target,
    last === undefined ? items : [last, ...items.filter((item) => item !== last)],
    asked,
  );
  if (isDryRun(context)) {
    const tried = before ?? last ?? items[0];
    return dryRunResult(
      context,
      tried === undefined
        ? {
            dryRun: true,
            wouldRun: false,
            steps: [],
            reasons: [
              { code: "checked_deploy_not_revertible", message: t("checked.cannotUndo", { target: name }) },
            ],
          }
        : await api.checkedDeploys.tryRevert(target, tried.id, asked),
    );
  }
  if (before !== undefined) {
    const action = await api.checkedDeploys.revert(target, before.id, { confirm: target.service, ...asked });
    return started(context, action, "checked.undoneBefore", name);
  }
  if (last === undefined) {
    throw new ClientError("checked_deploy_not_revertible", t("checked.cannotUndo", { target: name }), 409);
  }
  const version = last.previousRelease ?? "-";
  const databases = databasesToPutBack(last);
  const sharers = known.filter(({ service }) => databases.includes(service)).flatMap((one) => one.sharedWith);
  const confirm = confirmValue(
    context,
    t("checked.confirmUndo", {
      target: name,
      number: version,
      name: target.service,
      databases:
        databases.length === 0
          ? t("checked.confirmNoDatabase")
          : [
              t("checked.confirmDatabases", { names: databases.join(", ") }),
              ...(sharers.length === 0
                ? []
                : [t("checked.confirmShared", { names: [...new Set(sharers)].join(", ") })]),
            ].join(" "),
    }),
  );
  const action = await api.checkedDeploys.revert(target, last.id, { confirm, ...asked });
  return started(context, action, "checked.undoQueued", name, { version });
}
