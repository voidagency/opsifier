import { FILE_SOURCE_EXAMPLES, type FileChange, type FileExample } from "@opsifier/contract";

/** Where the helper has the volume. Paths under it are this side's, and every other one the other's. */
export const VOLUME_MOUNT = "/volume";

/** Problems kept with their words. One folder nobody may read can hold thousands of files. */
const MAX_PROBLEMS = 20;
export const MAX_LINE_CHARS = 1000;
/** Names kept of what is only here, so that a copy can delete those and no other. Beyond, it deletes none. */
export const MAX_DELETIONS = 50_000;
/** Together, names take three times that at most once they are bytes, which their place in the container holds. */
const MAX_DELETION_CHARS = 8_000_000;
/** Names kept of what comes into the folders there are, to see whether something here has them already. */
const MAX_ARRIVALS = 100_000;

/** One changed name: what happened to it in rsync's code of eleven characters, its size, its path. */
const CHANGE = /^(\*deleting {2}|[<>ch.*][fdLDS][^ ]{9}) (\d+) (.+)$/s;
const COUNT = /^Number of (files|created files): (\d+)(?: \((.+)\))?$/;
const TOTAL = /^(Number of regular files transferred|Total transferred file size|Total file size): (\d+)/;
const FAILURE = /^rsync: (?:\[\w+\] )?[^"]*"(.+)"(?: \(in [^)"]+\))?(?: failed)?: ([^"]+?)(?: \(\d+\))?$/;
/** Said of a problem that has a line of its own, or of nothing anyone has to know. */
const REMARKS = [
  /^skipping non-regular file /,
  /^file has vanished: /,
  /^cannot delete non-empty directory: /,
  /^IO error encountered -- skipping file deletion$/,
  /^Number of deleted files: /,
  /^rsync error: /,
  /^sent [\d.]+ bytes /,
  /^total size is /,
  /^(?:Literal data|Matched data|File list (?:size|generation time|transfer time)|Total bytes (?:sent|received)): /,
];

interface Kinds {
  total: number;
  reg: number;
  dir: number;
}

/** What each side is called when something of it is named: the volume, and the other server. */
export interface Sides {
  here: string;
  there: string;
}

/** `12 (reg: 8, dir: 3, link: 1)`, where a kind there is none of is left out. */
function kindsOf(total: string, detail: string | undefined): Kinds {
  const of = (kind: string) => Number(new RegExp(`\\b${kind}: (\\d+)`).exec(detail ?? "")?.[1] ?? 0);
  return { total: Number(total), reg: of("reg"), dir: of("dir") };
}

export interface TransferCounts {
  sourceFiles: number;
  sourceBytes: number;
  /** Links and the like, which are never copied. */
  leftOut: number;
  localFiles: number;
  newFiles: number;
  changedFiles: number;
  /** Copied, or to be copied when it was only asked. */
  copiedFiles: number;
  copiedBytes: number;
  /** Deleted, or to be deleted, with links among them. */
  deletedFiles: number;
}

/** Reads what rsync says as it goes: the counts from its summary, and a few names of each kind. */
export class TransferReport {
  readonly examples: FileExample[] = [];
  /** What could not be read there or written here, for as many as are kept. */
  readonly problems: string[] = [];
  problemCount = 0;
  /** What is only here, or was, as rsync writes it, for as many as are kept. A folder ends with a slash. */
  readonly extra: string[] = [];
  /** Counted from their lines: the summary leaves them out when the other side is older than rsync 3.1. */
  extraCount = 0;
  /** What is new there and comes into a folder that is here already, for as many as are kept. */
  readonly arrivals: string[] = [];
  arrivalCount = 0;
  private extraFiles = 0;
  private extraChars = 0;
  private newFolder: string | null = null;
  private readonly kinds = new Map<string, Kinds>();
  private readonly totals = new Map<string, number>();

  constructor(private readonly sides: Sides) {}

  add(line: string): void {
    const change = CHANGE.exec(line);
    if (change !== null) {
      this.addChange(change[1] as string, change[3] as string);
      return;
    }
    const count = COUNT.exec(line);
    if (count !== null) {
      this.kinds.set(count[1] as string, kindsOf(count[2] as string, count[3]));
      return;
    }
    const total = TOTAL.exec(line);
    if (total !== null) {
      this.totals.set(total[1] as string, Number(total[2]));
      return;
    }
    if (line.trim() !== "" && !REMARKS.some((remark) => remark.test(line))) {
      this.problemCount += 1;
      if (this.problems.length < MAX_PROBLEMS) {
        this.problems.push(describeProblem(line.slice(0, MAX_LINE_CHARS), this.sides));
      }
    }
  }

  /**
   * Null until the summary is there, which is the last thing said: nothing before it is a count. Null as
   * well when the summary can't tell a new file from a changed one, next to an rsync from before 2005.
   */
  get counts(): TransferCounts | null {
    const files = this.kinds.get("files");
    const created = this.kinds.get("created files");
    const transferred = this.totals.get("Number of regular files transferred");
    if (files === undefined || created === undefined || transferred === undefined) {
      return null;
    }
    return {
      sourceFiles: files.reg,
      sourceBytes: this.totals.get("Total file size") ?? 0,
      leftOut: files.total - files.reg - files.dir,
      localFiles: Math.max(0, files.reg - created.reg) + this.extraFiles,
      newFiles: created.reg,
      changedFiles: Math.max(0, transferred - created.reg),
      copiedFiles: transferred,
      copiedBytes: this.totals.get("Total transferred file size") ?? 0,
      deletedFiles: this.extraFiles,
    };
  }

  /** What is in a folder that is new itself can't be in the way of anything. The folder comes first. */
  private addArrival(path: string, isFolder: boolean): void {
    if (this.newFolder !== null && path.startsWith(this.newFolder)) {
      return;
    }
    if (isFolder) {
      this.newFolder = path;
    }
    this.arrivalCount += 1;
    if (this.arrivals.length < MAX_ARRIVALS) {
      this.arrivals.push(path);
    }
  }

  private addChange(code: string, path: string): void {
    const change = changeOf(code);
    // A folder ends with a slash. What is in it has lines of its own.
    const isFolder = path.endsWith("/");
    if (change === "extra") {
      this.extraCount += 1;
      this.extraFiles += isFolder ? 0 : 1;
      this.extraChars += path.length;
      if (this.extra.length < MAX_DELETIONS && this.extraChars <= MAX_DELETION_CHARS) {
        this.extra.push(path);
      }
    }
    if (code.endsWith("+++++++++")) {
      this.addArrival(path, isFolder);
    }
    if (change === null || isFolder) {
      return;
    }
    if (this.examples.filter((example) => example.change === change).length < FILE_SOURCE_EXAMPLES) {
      this.examples.push({ change, path: path.slice(0, MAX_LINE_CHARS) });
    }
  }
}

function changeOf(code: string): FileChange | null {
  if (code.startsWith("*deleting")) {
    return "extra";
  }
  if (!code.startsWith(">f")) {
    return null;
  }
  return code.endsWith("+++++++++") ? "new" : "changed";
}

/**
 * `old.example.com:/srv/closed: Permission denied`, with places named as scp does, whatever the language
 * around it. From rsync's own sentence, or that sentence if it is another.
 */
function describeProblem(line: string, { here, there }: Sides): string {
  const failure = FAILURE.exec(line);
  if (failure === null) {
    return line;
  }
  const [, path = "", reason = ""] = failure;
  const isHere = path === VOLUME_MOUNT || path.startsWith(`${VOLUME_MOUNT}/`);
  return `${isHere ? `${here}:${path.slice(VOLUME_MOUNT.length + 1)}` : `${there}:${path}`}: ${reason}`;
}
