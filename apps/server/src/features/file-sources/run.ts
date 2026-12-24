import { lstat } from "node:fs/promises";
import { join } from "node:path";
import {
  FILE_SOURCE_EXAMPLES,
  type FileComparison,
  type FileCopy,
  type FileExample,
} from "@opsifier/contract";
import type { ActionContext } from "../../core/actions";
import type { AppDeps } from "../../core/context";
import {
  describeFailure,
  freeBytes,
  humanSize,
  progressLogger,
  takeVolumeBackup,
  volumeDirectory,
} from "../backups/run";
import { assertNoUnresolvedRestore, mountedVolumes } from "../backups/service";
import { safetyProvider } from "../data-import/source";
import { isHostKnown } from "../known-hosts/service";
import { requireService, type ServiceTarget } from "../services/service";
import { takenNames } from "./names";
import { type FileSourceRow, findFileSource, saveComparison, saveCopy } from "./repo";
import { MAX_DELETIONS, type TransferCounts, type TransferReport } from "./report";
import { type Transfer, type TransferResult, transferFiles } from "./transfer";

/** What a copy leaves free. The panel's own data and every other volume are on the same disk. */
const LEFT_FREE_BYTES = 500_000_000;
const ROOM_CHECK_MS = 1000;

export interface CopyChoices {
  deleteExtra: boolean;
  deleteLimitPercent: number;
  safetyBackup: boolean;
}

/** What was looked at, and everything that has to hold for it when the work begins. */
interface Prepared {
  row: FileSourceRow;
  transfer: Omit<Transfer, "kind" | "deletions" | "signal">;
  where: string;
}

/** What a comparison found, and what it takes to copy safely after it. */
interface Looked {
  found: FileComparison;
  /** What is only here, by name. */
  extra: readonly string[];
  /** More is only here than names are kept of. */
  tooManyExtra: boolean;
  /** Something here may be lost without being replaced or deleted by name. */
  mayMakeRoom: boolean;
}

const counted = (count: number, what: string): string =>
  `${count.toLocaleString("en")} ${what}${count === 1 ? "" : "s"}`;

/**
 * Whom the files are for: whoever has the folder they go into, or the closest one above it that is
 * there. Read from the server's side, where a link the app left in its volume is only a link.
 */
export async function ownerOf(volume: string, folder: string): Promise<string> {
  let found = await lstat(volume);
  let path = volume;
  for (const segment of folder.split("/").filter((name) => name !== "")) {
    path = join(path, segment);
    const next = await lstat(path).catch(() => null);
    if (next === null) {
      break;
    }
    if (!next.isDirectory()) {
      throw new Error(
        `${path.slice(volume.length + 1)} is not a folder of this volume, but a file or a link.`,
      );
    }
    found = next;
  }
  return `${found.uid}:${found.gid}`;
}

async function prepare(deps: AppDeps, target: ServiceTarget, id: string): Promise<Prepared> {
  const row = findFileSource(deps.db, target, id);
  if (row === undefined) {
    throw new Error("This source is no longer there.");
  }
  const { settings, sealedPrivateKey } = row;
  const { host, port, volumeName, folder } = settings;
  if (!mountedVolumes(deps, target, requireService(deps, target)).some(({ name }) => name === volumeName)) {
    throw new Error("This service no longer has this volume.");
  }
  if (!isHostKnown(deps, host, port)) {
    throw new Error(`The identity of ${host} is not under Known hosts any more.`);
  }
  const directory = volumeDirectory(deps, target, volumeName);
  const owner = await ownerOf(directory, folder);
  return {
    row,
    transfer: { settings, sealedPrivateKey, volumeDirectory: directory, owner },
    where: folder === "" ? `volume ${volumeName}` : `${folder} in volume ${volumeName}`,
  };
}

function countsOf(report: TransferReport): TransferCounts {
  const { counts } = report;
  if (counts === null) {
    throw new Error("rsync did not say what it did.");
  }
  return counts;
}

function logProblems(report: TransferReport, ctx: ActionContext): void {
  for (const problem of report.problems) {
    ctx.log(`Left aside: ${problem}`);
  }
  const more = report.problemCount - report.problems.length;
  if (more > 0) {
    ctx.log(`And ${counted(more, "other")}`);
  }
}

async function compare(
  deps: AppDeps,
  { row, transfer, where }: Prepared,
  ctx: ActionContext,
): Promise<Looked> {
  const { user, host, sourceFolder, folder, exclude } = transfer.settings;
  ctx.log(`Comparing ${sourceFolder} of ${user}@${host} with ${where}`);
  if (exclude.length > 0) {
    ctx.log(`Left alone on both sides: ${exclude.join(", ")}`);
  }
  const { report, incomplete } = await transferFiles(deps, {
    ...transfer,
    kind: "compare",
    deletions: [],
    signal: ctx.signal,
  });
  const counts = countsOf(report);
  const taken = await takenNames(join(transfer.volumeDirectory, folder), report.arrivals);
  const newFiles = counts.newFiles - taken.filter((name) => !name.endsWith("/")).length;
  const changedFiles = counts.changedFiles + taken.length;
  const localFiles = counts.localFiles + taken.length;
  const problems = report.problems.slice(0, FILE_SOURCE_EXAMPLES);
  if (incomplete && problems.length === 0) {
    problems.push("Something could not be read, and rsync did not say what");
  }
  // rsync stops looking for what is only here as soon as it can't read all there is on the other side.
  const certain = problems.length === 0;
  const comparison: FileComparison = {
    comparedAt: new Date(deps.now()).toISOString(),
    sourceFiles: counts.sourceFiles,
    sourceBytes: counts.sourceBytes,
    localFiles: certain ? localFiles : null,
    newFiles,
    changedFiles,
    extraFiles: certain ? counts.deletedFiles : null,
    copyBytes: counts.copiedBytes,
    leftOut: counts.leftOut,
    problems,
    examples: withTaken(report.examples, taken),
  };
  saveComparison(deps.db, row.id, comparison);
  ctx.log(
    `There: ${counted(counts.sourceFiles, "file")}, ${humanSize(counts.sourceBytes)}.${certain ? ` Here: ${counted(localFiles, "file")}.` : ""}`,
  );
  ctx.log(
    `${newFiles.toLocaleString("en")} new, ${changedFiles.toLocaleString("en")} changed${certain ? `, ${counts.deletedFiles.toLocaleString("en")} only here` : ""}. To copy: ${humanSize(counts.copiedBytes)}.`,
  );
  if (taken.length > 0) {
    const names = taken.slice(0, FILE_SOURCE_EXAMPLES).join(", ");
    ctx.log(`Something else here has the name of a file or a folder there, and gives way to it: ${names}`);
  }
  if (counts.leftOut > 0) {
    ctx.log(`${counted(counts.leftOut, "link or special file")} there, which are never copied`);
  }
  if (!certain) {
    ctx.log("Not everything could be read, so which files are only here is not known");
  }
  logProblems(report, ctx);
  return {
    found: comparison,
    extra: report.extra,
    tooManyExtra: report.extraCount > report.extra.length,
    mayMakeRoom: report.arrivalCount > report.arrivals.length,
  };
}

/** What has to give way is replaced, whatever it is replaced with. */
function withTaken(examples: readonly FileExample[], taken: readonly string[]): FileExample[] {
  const replaced = taken.map((path): FileExample => ({ change: "changed", path }));
  const others = examples.filter(({ change, path }) => change !== "new" || !taken.includes(path));
  const changed = [...replaced, ...others.filter(({ change }) => change === "changed")];
  return taken.length === 0
    ? [...examples]
    : [...changed.slice(0, FILE_SOURCE_EXAMPLES), ...others.filter(({ change }) => change !== "changed")];
}

/** Says what a copy would do, and does nothing. */
export async function performComparison(
  deps: AppDeps,
  target: ServiceTarget,
  id: string,
  ctx: ActionContext,
): Promise<void> {
  await compare(deps, await prepare(deps, target, id), ctx);
}

/** Everything that keeps a copy from deleting what it should not, before it has changed anything. */
function assertDeletionAllowed(
  { found: { sourceFiles, localFiles, extraFiles, problems }, tooManyExtra }: Looked,
  limitPercent: number,
): void {
  const nothing = "Nothing was copied or deleted.";
  if (extraFiles === null || localFiles === null) {
    throw new Error(
      `Some folders can't be read, so which files are only here is not known. ${nothing} Copy without deleting, or see to those folders first: ${problems[0]}`,
    );
  }
  if (extraFiles === 0) {
    return;
  }
  if (sourceFiles === 0) {
    throw new Error(`The folder there holds no file, so everything here would go. ${nothing}`);
  }
  const percent = (extraFiles / localFiles) * 100;
  if (percent > limitPercent) {
    throw new Error(
      `${counted(extraFiles, "file")} of the ${localFiles.toLocaleString("en")} here would be deleted, ${percent < 10 ? percent.toFixed(1) : Math.round(percent)} %, and the limit is ${limitPercent} %. ${nothing}`,
    );
  }
  if (tooManyExtra) {
    throw new Error(
      `More than ${MAX_DELETIONS.toLocaleString("en")} files and folders are only here, which is more than a copy deletes. ${nothing} Copy without deleting, and remove what you don't need yourself.`,
    );
  }
}

async function assertRoom(deps: Pick<AppDeps, "config">, bytes: number): Promise<void> {
  const free = await freeBytes(deps.config.dataDir);
  if (free < bytes + LEFT_FREE_BYTES) {
    throw new Error(
      `Not enough disk space: there is ${humanSize(bytes)} to copy, ${humanSize(free)} is free, and ${humanSize(LEFT_FREE_BYTES)} of that is left alone. Nothing was copied.`,
    );
  }
}

/** Ends a copy before it takes the last of the disk: what is there can have grown since it was counted. */
async function whileThereIsRoom<T>(
  deps: Pick<AppDeps, "config">,
  signal: AbortSignal,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const full = new AbortController();
  const look = async () => {
    const free = await freeBytes(deps.config.dataDir);
    if (free < LEFT_FREE_BYTES) {
      full.abort(
        new Error(
          `This server's disk is nearly full, ${humanSize(free)} is left, so the copy was stopped. There is more to copy than when it was counted, or something else fills the disk. What had arrived stays.`,
        ),
      );
    }
  };
  const timer = setInterval(() => void look().catch(() => undefined), ROOM_CHECK_MS);
  try {
    return await work(AbortSignal.any([signal, full.signal]));
  } finally {
    clearInterval(timer);
  }
}

async function takeSafetyBackup(
  deps: AppDeps,
  target: ServiceTarget,
  volumeName: string,
  ctx: ActionContext,
): Promise<void> {
  ctx.phase("safety");
  ctx.log("Taking a safety backup of the volume, since files of it are to be replaced or deleted");
  try {
    await takeVolumeBackup(
      deps,
      {
        target,
        volumeName,
        provider: safetyProvider(deps),
        directory: `safety/${target.projectName}/${target.serviceName}`,
        origin: "safety",
        configId: null,
        name: "Before copying files",
      },
      ctx,
    );
  } catch (error) {
    ctx.signal.throwIfAborted();
    throw new Error(
      `Nothing was copied, because the safety backup could not be taken: ${describeFailure(error)} If you can do without one, copy again and leave it out.`,
    );
  }
}

/** What came of a copy that was let go ahead. */
interface Copied {
  /** Null when there was nothing to bring. */
  result: TransferResult | null;
  /** What could not be read when it looked. */
  problems: readonly string[];
  /** Whether it had files to delete. */
  deleting: boolean;
}

/** What it would delete, the room it takes and whether anything is lost by it are only known once it has looked. */
async function lookThenCopy(
  deps: AppDeps,
  target: ServiceTarget,
  id: string,
  choices: CopyChoices,
  ctx: ActionContext,
  begin: () => void,
): Promise<Copied> {
  assertNoUnresolvedRestore(deps, target);
  const prepared = await prepare(deps, target, id);
  const { transfer, where } = prepared;
  ctx.phase("comparing");
  const looked = await compare(deps, prepared, ctx);
  if (choices.deleteExtra) {
    assertDeletionAllowed(looked, choices.deleteLimitPercent);
  }
  const { found } = looked;
  const { copyBytes, problems } = found;
  const extraFiles = choices.deleteExtra ? (found.extraFiles ?? 0) : 0;
  const deleting = extraFiles > 0;
  if (found.newFiles + found.changedFiles === 0 && !deleting) {
    return { result: null, problems, deleting };
  }
  await assertRoom(deps, copyBytes);
  if (choices.safetyBackup && (found.changedFiles > 0 || deleting || looked.mayMakeRoom)) {
    await takeSafetyBackup(deps, target, transfer.settings.volumeName, ctx);
    // The backup is on the same disk.
    await assertRoom(deps, copyBytes);
  }

  begin();
  ctx.phase("copying");
  ctx.log(
    `Copying into ${where}. ${deleting ? `${counted(extraFiles, "file")} only here will be deleted.` : "The files that are only here stay."}`,
  );
  if (transfer.owner.startsWith("0:")) {
    ctx.log(
      "That folder belongs to root, so what is copied will too. If the app runs as another user, it can only read what everyone may, and write into none of it, until chown gives it to that user.",
    );
  }
  const progress = progressLogger(ctx, "Received", copyBytes);
  let received = 0;
  const result = await whileThereIsRoom(deps, ctx.signal, (signal) =>
    transferFiles(deps, {
      ...transfer,
      kind: "copy",
      deletions: deleting ? looked.extra : [],
      signal,
      onReceived: (bytes) => {
        received += bytes;
        progress(received);
      },
    }),
  );
  return { result, problems, deleting };
}

/** Brings a folder of a volume up to date with one of another server, and keeps what came of it. */
export async function performCopy(
  deps: AppDeps,
  target: ServiceTarget,
  id: string,
  choices: CopyChoices,
  ctx: ActionContext,
): Promise<void> {
  const record = (outcome: FileCopy["outcome"], counts?: TransferCounts) =>
    saveCopy(deps.db, id, {
      actionId: ctx.id,
      finishedAt: new Date(deps.now()).toISOString(),
      outcome,
      copiedFiles: counts?.copiedFiles ?? 0,
      copiedBytes: counts?.copiedBytes ?? 0,
      deletedFiles: counts?.deletedFiles ?? 0,
    });

  let copied: Copied;
  try {
    // From there on what was counted holds no more, even if nobody is left to say how it ended.
    copied = await lookThenCopy(deps, target, id, choices, ctx, () => record("unfinished"));
  } catch (error) {
    record(ctx.signal.aborted ? "cancelled" : "failed");
    throw error;
  }

  const { result, problems, deleting } = copied;
  if (result === null) {
    const [problem] = problems;
    record(problem === undefined ? "succeeded" : "partial");
    if (problem !== undefined) {
      throw new Error(
        `Every file that could be read is already here, but not everything could be: ${problem}`,
      );
    }
    ctx.log("Every file there is already here, and is the same");
    return;
  }

  const counts = countsOf(result.report);
  const deleted =
    counts.deletedFiles > 0
      ? `, and ${counts.deletedFiles.toLocaleString("en")} deleted`
      : deleting
        ? ", and none deleted"
        : "";
  const done = `${counted(counts.copiedFiles, "file")} copied, ${humanSize(counts.copiedBytes)}${deleted}`;
  record(result.incomplete ? "partial" : "succeeded", counts);
  ctx.log(done);
  if (result.incomplete) {
    logProblems(result.report, ctx);
    throw new Error(
      `${done}, but not everything could be: ${result.report.problems[0] ?? "rsync did not say why"}`,
    );
  }
}
