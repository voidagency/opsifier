import { ClientError, type ImageRef } from "@opsifier/client";
import { gainedBytes, type ImageBuild, type StartImageBuildRequest } from "@opsifier/contract";
import { formatTime, renderFields, renderTable, sizeText } from "./format";
import { dryRunResult, isDryRun, requestKeyOf, requestOptions } from "./requests";
import {
  argument,
  type Command,
  type CommandContext,
  type CommandResult,
  noMoreArguments,
  onlyFlags,
  orMissing,
  parseTarget,
  positiveInteger,
  textFlag,
  usage,
  verbOf,
} from "./shared";
import { durationText, pollUntil, showNewOutput } from "./wait";

/** The builds of the images that the panel makes from their repository: the last ones, one of them, a new one. */

const FINISHED = new Set<ImageBuild["status"]>(["succeeded", "failed", "cancelled"]);
/** What each flag names in the repository, as the API calls it. */
const KINDS = ["branch", "tag", "commit"] as const;

const nameOf = ({ project, image }: ImageRef): string => `${project}/${image}`;

const askedBy = ({ actorEmail, origin, originDetail }: ImageBuild): string =>
  `${actorEmail ?? "-"} (${[origin, originDetail].filter((part) => part !== null).join(", ")})`;

/** What it weighs, and what it gained when that is worth a word. A panel of an earlier version doesn't say it. */
function weightText({ t }: CommandContext, build: ImageBuild): string {
  const gained = gainedBytes({ sizeBytes: build.sizeBytes, sizeBefore: build.sizeBefore ?? null });
  return [
    sizeText(build.sizeBytes ?? 0),
    ...(gained === null ? [] : [t("builds.gained", { size: sizeText(gained) })]),
  ].join(", ");
}

function buildText(context: CommandContext, target: ImageRef, build: ImageBuild): string {
  const { t } = context;
  const { status, wait, problem, ref, commit, names, repositories, digest, sizeBytes } = build;
  // A panel of an earlier version doesn't say it at all.
  const requestKey = build.requestKey ?? null;
  const fields: Array<[string, string]> = [
    [
      t("col.status"),
      [t(`builds.status.${status}`), ...(wait === null ? [] : [t(`builds.wait.${wait.reason}`)])].join(": "),
    ],
    ...(problem === null ? [] : [[t("field.error"), problem.message] as [string, string]]),
    [t("builds.from"), `${t(`builds.kind.${ref.kind}`)} ${ref.name}`],
    ...(ref.kind === "commit" ? [] : [[t("builds.commit"), commit] as [string, string]]),
    [t("builds.names"), names.map(({ name }) => name).join(", ") || "-"],
    [t("builds.repositories"), repositories.join(", ") || "-"],
    ...(digest === null ? [] : [[t("builds.digest"), digest] as [string, string]]),
    ...(sizeBytes === null ? [] : [[t("builds.size"), weightText(context, build)] as [string, string]]),
    [t("field.by"), askedBy(build)],
    ...(requestKey === null ? [] : [[t("builds.requestKey"), requestKey] as [string, string]]),
    [t("field.created"), formatTime(build.requestedAt)],
    [t("field.started"), formatTime(build.startedAt)],
    [t("field.finished"), formatTime(build.finishedAt)],
  ];
  return [
    t("builds.heading", { image: nameOf(target), number: build.number }),
    renderFields(fields),
    ...(build.actionId === null ? [] : [context.styles.dim(t("builds.output", { action: build.actionId }))]),
  ].join("\n");
}

async function list(context: CommandContext, target: ImageRef): Promise<CommandResult> {
  const { t, api, flags } = context;
  const limit = flags.limit === undefined ? undefined : positiveInteger(context, String(flags.limit));
  const page = await api.imageBuilds.list(target, { limit });
  return {
    data: page,
    text: () =>
      page.items.length === 0
        ? t("empty.builds", { image: nameOf(target) })
        : renderTable(
            [
              t("col.build"),
              t("col.status"),
              t("col.builtFrom"),
              t("col.commit"),
              t("col.names"),
              t("col.started"),
              t("col.duration"),
            ],
            page.items.map((build) => [
              String(build.number),
              t(`builds.status.${build.status}`),
              build.ref.kind === "commit" ? "-" : build.ref.name,
              build.commit.slice(0, 12),
              build.names.map(({ name }) => name).join(", ") || "-",
              formatTime(build.startedAt),
              durationText(build.startedAt, build.finishedAt),
            ]),
          ),
  };
}

/** What to build: one thing of the repository, named by the flag that says what it is. */
function askedFor(context: CommandContext): StartImageBuildRequest {
  const named = KINDS.flatMap((kind) => {
    const name = textFlag(context, kind);
    return name === undefined ? [] : [{ kind, name }];
  });
  const [ref, ...others] = named;
  if (ref === undefined || others.length > 0) {
    throw usage(context.t("usage.buildOf"));
  }
  return { ref, ...(context.flags.fresh === true ? { fresh: true } : {}), ...requestKeyOf(context) };
}

/** Follows a build to its end, its output printed as it comes. One that made no image ends with exit code 1. */
async function follow(context: CommandContext, target: ImageRef, asked: ImageBuild): Promise<CommandResult> {
  const { api, t, mode, styles } = context;
  const values = { image: nameOf(target), number: asked.number };
  if (mode === "text") {
    context.print(styles.dim(t("builds.following", values)));
  }
  let shown = "";
  const { build } = await pollUntil(
    context,
    `#${asked.number}`,
    async (signal) => {
      const found = await api.imageBuilds.read(target, asked.number, signal);
      // The activity keeps an output for a while, and the build stays longer.
      const output =
        mode === "text" && found.actionId !== null
          ? await orMissing(api.action(found.actionId, signal))
          : undefined;
      return { build: found, log: output?.log ?? "" };
    },
    (found) => FINISHED.has(found.build.status),
    ({ log }) => {
      if (log !== "") {
        shown = showNewOutput(context, shown, log);
      }
    },
    { detached: "builds.detached", gaveUp: "builds.gaveUp" },
  );
  if (shown !== "" && !shown.endsWith("\n")) {
    context.write("\n");
  }
  const result = { data: build, text: () => buildText(context, target, build) };
  if (build.status === "succeeded") {
    return result;
  }
  context.print(mode === "json" ? JSON.stringify(build, null, 2) : `\n${result.text()}`);
  const reason = build.problem?.message;
  throw new ClientError(
    "image_not_built",
    build.status === "cancelled"
      ? t(reason === undefined ? "builds.stopped" : "builds.cancelled", { ...values, reason: reason ?? "" })
      : t("builds.failed", { ...values, reason: reason ?? "-" }),
  );
}

async function start(context: CommandContext, target: ImageRef): Promise<CommandResult> {
  const { api, t, flags, styles } = context;
  const request = askedFor(context);
  if (isDryRun(context)) {
    return dryRunResult(context, await api.imageBuilds.tryOut(target, request));
  }
  const build = await api.imageBuilds.start(target, request);
  if (flags.detach !== true) {
    return follow(context, target, build);
  }
  const values = { image: nameOf(target), number: build.number };
  return {
    data: build,
    text: () =>
      [
        t(build.repeated === true ? "builds.askedBefore" : "builds.asked", values),
        styles.dim(t("builds.next", values)),
      ].join("\n"),
  };
}

async function run(context: CommandContext): Promise<CommandResult> {
  const { verb, from } = verbOf(context, ["start"]);
  const { project, service: image } = parseTarget(context, argument(context, from, "<project>/<image>"));
  const target: ImageRef = { project, image };
  if (verb === "start") {
    noMoreArguments(context, from + 1);
    onlyFlags(context, "builds start", [...KINDS, "fresh", "detach", ...Object.keys(requestOptions)]);
    return start(context, target);
  }
  noMoreArguments(context, 2);
  const named = context.positionals[1];
  onlyFlags(context, "builds <project>/<image>", named === undefined ? ["limit"] : []);
  if (named === undefined) {
    return list(context, target);
  }
  const build = await context.api.imageBuilds.read(target, positiveInteger(context, named));
  return { data: build, text: () => buildText(context, target, build) };
}

export const BUILDS_COMMAND: Command = {
  name: "builds",
  group: "everyday",
  verbs: ["start"],
  args: "<project>/<image> [<number>]",
  more: ["builds start <project>/<image> (--branch | --tag | --commit) <name> [--fresh] [--detach]"],
  options: {
    limit: { type: "string", short: "n", description: "flag.limit" },
    branch: { type: "string", description: "flag.buildBranch" },
    tag: { type: "string", description: "flag.buildTag" },
    commit: { type: "string", description: "flag.buildCommit" },
    fresh: { type: "boolean", description: "flag.fresh" },
    ...requestOptions,
    detach: { type: "boolean", short: "d", description: "flag.detachWork" },
  },
  run,
};
