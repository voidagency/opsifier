import { ClientError, type ServiceRef } from "@opsifier/client";
import {
  DEFAULT_DELETE_LIMIT_PERCENT,
  type FileComparison,
  type FileSource,
  type FileSourceList,
  fileSourceStanding,
  isComparisonCurrent,
  type SaveFileSourceRequest,
  suggestedExclusions,
} from "@opsifier/contract";
import { confirmName, volumeOf } from "./data-import";
import { formatTime, renderFields, renderTable, sizeText } from "./format";
import {
  type Command,
  type CommandContext,
  type CommandResult,
  detachOption,
  type Form,
  followed,
  label,
  namesFlag,
  noMoreArguments,
  onlyService,
  positiveInteger,
  requireYes,
  runForm,
  serviceAt,
  serviceBefore,
  started,
  textFlag,
  usage,
  waitOption,
  yesOption,
} from "./shared";

/**
 * Brings the files of another server into a volume, over SSH and never the other way. The panel does it:
 * nothing goes through this machine.
 */

const PLACE = "<account>@<server>:<folder>";

/** `deploy@old.example.com:/srv/site/files`, as scp writes it. */
const placeText = ({ user, host, port, sourceFolder }: FileSource): string =>
  `${user}@${host}${port === 22 ? "" : `:${port}`}:${sourceFolder}`;

const intoText = ({ volumeName, folder }: FileSource): string =>
  folder === "" ? volumeName : `${volumeName}/${folder}`;

/** Where the files are, from the way scp says it: an account, a server, and a full path after a colon. */
function placeOf(
  context: CommandContext,
  value: string,
): Pick<SaveFileSourceRequest, "user" | "host" | "sourceFolder"> {
  const found = /^([^@\s]+)@([^:/\s]+):(\/.*)$/.exec(value);
  if (found === null) {
    throw usage(context.t("usage.filesPlace", { value, form: PLACE }));
  }
  const [, user = "", host = "", sourceFolder = ""] = found;
  return { user, host, sourceFolder };
}

const count = (value: number): string => value.toLocaleString("en");

/** A source by its server, or by its id when several have the same one. The only one when none is named. */
function sourceNamed(
  { t }: CommandContext,
  target: ServiceRef,
  { items }: FileSourceList,
  wanted: string | undefined,
): FileSource {
  const [found, ...others] =
    wanted === undefined
      ? items
      : items.some(({ id }) => id === wanted)
        ? items.filter(({ id }) => id === wanted)
        : items.filter(({ host }) => host === wanted);
  if (found === undefined) {
    const names = [...new Set(items.map(({ host }) => host))].join(", ");
    throw new ClientError(
      "unknown_file_source",
      items.length === 0
        ? t("files.none", { target: label(target), form: PLACE })
        : t("files.unknown", { target: label(target), name: wanted ?? "", names }),
      404,
    );
  }
  if (others.length > 0) {
    const names = [found, ...others].map((one) => `${one.id} (${placeText(one)})`).join(", ");
    throw usage(t("usage.filesSource", { names }));
  }
  return found;
}

/** The service, and the one of its sources that is meant: `[<project>/<service>] [<server>]`. */
async function chosen(
  context: CommandContext,
  from: number,
): Promise<{ target: ServiceRef; source: FileSource }> {
  const { target, next } = await serviceAt(context, from);
  noMoreArguments(context, next + 1);
  const known = await context.api.fileSources.list(target);
  return { target, source: sourceNamed(context, target, known, context.positionals[next]) };
}

function stateText({ t }: CommandContext, source: FileSource): string {
  const standing = fileSourceStanding(source);
  const { lastComparison: found, lastCopy } = source;
  const state =
    standing === "differs" && found !== null
      ? t("files.state.differs", {
          new: count(found.newFiles),
          changed: count(found.changedFiles),
          size: sizeText(found.copyBytes),
        })
      : t(`files.state.${standing}`);
  const when = isComparisonCurrent(source) ? found?.comparedAt : lastCopy?.finishedAt;
  return when === undefined ? state : `${state}, ${formatTime(when)}`;
}

async function showSources(context: CommandContext, next: number): Promise<CommandResult> {
  const { t } = context;
  const target = await onlyService(context, next);
  const known = await context.api.fileSources.list(target);
  return {
    data: known,
    text: () => {
      if (known.items.length === 0) {
        return t("files.none", { target: label(target), form: PLACE });
      }
      const first = known.items.find((source) => fileSourceStanding(source) === "never");
      return [
        renderTable(
          [t("col.from"), t("col.into"), t("col.state")],
          known.items.map((source) => [placeText(source), intoText(source), stateText(context, source)]),
        ),
        ...(known.items.some(({ hostKnown }) => !hostKnown) ? [t("files.identity")] : []),
        ...(first === undefined ? [] : [t("files.nextLine", { target: label(target), server: first.host })]),
      ].join("\n");
    },
  };
}

/** What is left to do on the other server and here, once it is there. */
function stepsText({ t }: CommandContext, target: ServiceRef, source: FileSource): string {
  const { exclude, user, authorizedKey, hostKnown, host } = source;
  return [
    ...(exclude.length === 0 ? [] : [t("files.leftAlone", { folders: exclude.join(", ") })]),
    t("files.addLine", { user }),
    authorizedKey,
    ...(hostKnown ? [] : [t("files.identity")]),
    t("files.nextCompare", { target: label(target), server: host }),
  ].join("\n");
}

const portFlag = (context: CommandContext): number | undefined => {
  const port = textFlag(context, "port");
  return port === undefined ? undefined : positiveInteger(context, port);
};

async function addSource(context: CommandContext, next: number): Promise<CommandResult> {
  const { t, api, flags } = context;
  const { target, value } = await serviceBefore(context, next, PLACE);
  const place = placeOf(context, value);
  const { volumes } = await api.fileSources.list(target);
  const source = await api.fileSources.add(target, {
    ...place,
    port: portFlag(context),
    volumeName: volumeOf(context, target, volumes),
    folder: textFlag(context, "folder"),
    exclude:
      flags.exclude === undefined ? suggestedExclusions(place.sourceFolder) : namesFlag(context, "exclude"),
  });
  return {
    data: source,
    text: () =>
      [
        t("files.added", { from: placeText(source), place: intoText(source), target: label(target) }),
        stepsText(context, target, source),
      ].join("\n"),
  };
}

async function setSource(context: CommandContext, next: number): Promise<CommandResult> {
  const { t, api, flags } = context;
  const { target, source: before } = await chosen(context, next);
  const from = textFlag(context, "from");
  const volume = textFlag(context, "volume");
  const changes = {
    ...(from === undefined ? {} : placeOf(context, from)),
    port: portFlag(context) ?? before.port,
    volumeName:
      volume === undefined
        ? before.volumeName
        : volumeOf(context, target, (await api.fileSources.list(target)).volumes),
    folder: textFlag(context, "folder") ?? before.folder,
    exclude: flags.exclude === undefined ? before.exclude : namesFlag(context, "exclude"),
  };
  const { user, host, sourceFolder } = before;
  const source = await api.fileSources.save(target, before.id, { user, host, sourceFolder, ...changes });
  const moved = source.authorizedKey !== before.authorizedKey || source.host !== before.host;
  return {
    data: source,
    text: () =>
      [
        t("files.changed", { from: placeText(source), place: intoText(source), target: label(target) }),
        moved
          ? stepsText(context, target, source)
          : t("files.nextCompare", { target: label(target), server: source.host }),
      ].join("\n"),
  };
}

/** The line alone, so that it can be sent to the other server as it is. */
async function showLine(context: CommandContext, next: number): Promise<CommandResult> {
  const { source } = await chosen(context, next);
  return { data: { authorizedKey: source.authorizedKey }, text: () => source.authorizedKey };
}

function comparisonText(
  { t }: CommandContext,
  target: ServiceRef,
  source: FileSource,
  found: FileComparison,
): string {
  const { problems, examples, leftOut } = found;
  const known = (value: number | null) => (value === null ? t("files.notKnown") : count(value));
  return [
    `${placeText(source)} → ${label(target)}, ${intoText(source)}`,
    renderFields([
      [t("field.newFiles"), count(found.newFiles)],
      [t("field.changedFiles"), count(found.changedFiles)],
      [t("field.extraFiles"), known(found.extraFiles)],
      [t("field.toCopy"), sizeText(found.copyBytes)],
      [t("field.there"), `${count(found.sourceFiles)}, ${sizeText(found.sourceBytes)}`],
      [t("field.here"), known(found.localFiles)],
    ]),
    ...(problems.length === 0 ? [] : [t("files.problems"), ...problems.map((problem) => `  - ${problem}`)]),
    ...(leftOut === 0 ? [] : [t("files.leftOut", { count: count(leftOut) })]),
    ...(examples.length === 0
      ? []
      : [
          renderTable(
            [t("col.change"), t("col.file")],
            examples.map(({ change, path }) => [t(`files.change.${change}`), path]),
          ),
        ]),
    found.newFiles + found.changedFiles === 0
      ? t("files.nothingToCopy")
      : t("files.nextCopy", { target: label(target), server: source.host, volume: source.volumeName }),
  ].join("\n");
}

async function compareFiles(context: CommandContext, next: number): Promise<CommandResult> {
  const { api } = context;
  const { target, source } = await chosen(context, next);
  const action = await api.fileSources.compare(target, source.id);
  return followed(context, action, target, async (ended) => {
    const now = (await api.fileSources.list(target)).items.find(({ id }) => id === source.id);
    const found = now?.lastComparison ?? null;
    return now === undefined || found === null
      ? ended
      : { data: now, text: () => comparisonText(context, target, now, found) };
  });
}

async function copyFiles(context: CommandContext, next: number): Promise<CommandResult> {
  const { t, api, flags } = context;
  const deleteExtra = flags.delete === true;
  const asked = textFlag(context, "delete-limit");
  if (asked !== undefined && !deleteExtra) {
    throw usage(t("usage.deleteLimitAlone"));
  }
  const limit = asked === undefined ? DEFAULT_DELETE_LIMIT_PERCENT : positiveInteger(context, asked);
  const safetyBackup = flags["no-safety-backup"] !== true;
  const { target, source } = await chosen(context, next);
  const { volumeName: name } = source;
  confirmName(
    context,
    name,
    [
      t("confirm.copyFiles", { from: placeText(source), place: intoText(source), target: label(target) }),
      t(safetyBackup ? "confirm.copyFilesBackup" : "confirm.copyFilesNoBackup"),
      t(deleteExtra ? "confirm.copyFilesDelete" : "confirm.copyFilesKeep", { limit }),
      t("confirm.copyFilesName", { name }),
    ].join(" "),
  );
  const action = await api.fileSources.copy(target, source.id, {
    deleteExtra,
    deleteLimitPercent: limit,
    safetyBackup,
    confirm: name,
  });
  return started(context, action, "files.copying", label(target), { from: placeText(source) });
}

async function removeSource(context: CommandContext, next: number): Promise<CommandResult> {
  const { t, api } = context;
  const { target, source } = await chosen(context, next);
  const named = { from: placeText(source), target: label(target) };
  requireYes(context, t("confirm.removeFiles", named));
  await api.fileSources.remove(target, source.id);
  return {
    data: { removed: source.id },
    text: () => t("files.removed", { ...named, user: source.user, host: source.host }),
  };
}

const FORMS: Readonly<Record<string, Form>> = {
  "": { run: showSources },
  add: { flags: ["port", "volume", "folder", "exclude"], run: addSource },
  set: { flags: ["from", "port", "volume", "folder", "exclude"], run: setSource },
  line: { run: showLine },
  compare: { flags: ["detach"], run: compareFiles },
  copy: { flags: ["delete", "delete-limit", "no-safety-backup", "confirm", "wait"], run: copyFiles },
  remove: { flags: ["yes"], run: removeSource },
};

export const FILES_COMMAND: Command = {
  name: "files",
  group: "everyday",
  verbs: ["add", "set", "line", "compare", "copy", "remove"],
  args: "[<project>/<service>]",
  more: [
    `files add [<project>/<service>] ${PLACE} [--port <port>] [--volume <name>] [--folder <path>] [--exclude <folder>]`,
    "files line [<project>/<service>] [<server>]",
    "files compare [<project>/<service>] [<server>] [--detach]",
    "files copy [<project>/<service>] [<server>] [--delete [--delete-limit <percent>]] [--no-safety-backup] --confirm <volume> [--wait]",
    `files set [<project>/<service>] [<server>] [--from ${PLACE}] [--port <port>] [--volume <name>] [--folder <path>] [--exclude <folder>]`,
    "files remove [<project>/<service>] [<server>] --yes",
  ],
  options: {
    from: { type: "string", description: "flag.filesFrom" },
    port: { type: "string", description: "flag.sshPort" },
    volume: { type: "string", description: "flag.importVolume" },
    folder: { type: "string", description: "flag.importFolder" },
    exclude: { type: "string", multiple: true, description: "flag.excludeFolder" },
    delete: { type: "boolean", description: "flag.deleteExtra" },
    "delete-limit": { type: "string", description: "flag.deleteLimit" },
    "no-safety-backup": { type: "boolean", description: "flag.noSafetyBackup" },
    confirm: { type: "string", description: "flag.confirmVolume" },
    ...yesOption,
    ...waitOption,
    ...detachOption,
  },
  run: (context) => runForm(context, "files", FORMS),
};
