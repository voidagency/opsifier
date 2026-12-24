import type { FileSourceSettings } from "@opsifier/contract";
import { KEY_WORDS } from "./key";
import type { TransferReport } from "./report";

/** What the script in the container ends with when it never gets as far as rsync. */
export const NOTHING_THERE = 90;
export const OUT_OF_VOLUME = 91;
export const NO_RULES = 92;

/** What the line that limits the key ends with when it is asked for anything else. */
const WORD_REFUSED = 64;
const NO_SUCH_COMMAND = 127;
const NO_CONNECTION = 255;
/** rsync's words for an answer that isn't another rsync's, and for one that never comes. */
const NOT_RSYNC = 2;
const NO_ANSWER = 30;

/** How long the other server may say nothing at all. A cut connection is noticed well before that. */
export const SILENCE_SECONDS = 300;

const NOISE = [/^\s*$/, /^@+$/, /^Warning: Permanently added/i, /^debug\d/];
const MAX_DETAIL_CHARS = 300;

interface Failure {
  /** What the container ended with, and what `ssh` did. Null when that isn't known. */
  exitCode: number | null;
  sshExitCode: number | null;
  /** What ssh printed, and what the other server did through it. */
  said: readonly string[];
  report: Pick<TransferReport, "problems">;
  settings: FileSourceSettings;
}

/** Why nothing could be compared or copied, and what to do about it, in a sentence or two. */
export function explainFailure({ exitCode, sshExitCode, said, report, settings }: Failure): string {
  const { host, user, sourceFolder } = settings;
  if (exitCode === OUT_OF_VOLUME) {
    return "The folder chosen here is a link that leads out of the volume, so nothing was done.";
  }
  if (exitCode === NO_RULES) {
    return "The list of the files to delete did not get through whole, so nothing was copied or deleted.";
  }
  const lines = said.filter((line) => !NOISE.some((pattern) => pattern.test(line)));
  const text = lines.join("\n");
  const last = (lines.at(-1) ?? report.problems.at(-1) ?? "").trim().slice(0, MAX_DETAIL_CHARS);
  const detail = last === "" ? "" : ` It says: ${last}`;
  if (exitCode === NOTHING_THERE) {
    return `The folder in the volume could not be opened.${detail}`;
  }

  if (exitCode === 0) {
    return `rsync on ${host} is too old to say which files are new and which have changed. Install a newer one there.`;
  }

  // The connection ends as well then, but not for a reason of its own.
  if (report.problems.some((problem) => /No space left on device/i.test(problem))) {
    return "This server's disk is full. What was copied before that stays.";
  }
  if (exitCode === NO_ANSWER) {
    return `Nothing more came from ${host} for ${SILENCE_SECONDS / 60} minutes, so this was stopped. The rsync there may be one that this one can't talk to.`;
  }
  if (sshExitCode === NO_CONNECTION) {
    if (/host key verification failed|host identification has changed|no .*host key is known/i.test(text)) {
      return `${host} is not the server it was: it has another key than the one confirmed under Known hosts. Nothing was exchanged with it.`;
    }
    if (/permission denied|too many authentication failures/i.test(text)) {
      return `${host} refused the key. Check that its line is in ~/.ssh/authorized_keys of the account ${user}, whole and on one line.`;
    }
    return `The connection to ${host} could not be made, or was cut.${detail}`;
  }
  if (sshExitCode === NO_SUCH_COMMAND) {
    // Its own words came back from a shell, which only happens when nothing stood between them.
    return Object.values(KEY_WORDS).some((word) => text.includes(word))
      ? `The key opens the whole account ${user} on ${host}, so it was not used. Put the line there whole, with everything before the key.`
      : `rsync is not installed on ${host}, or the account ${user} does not find it.${detail}`;
  }
  if (sshExitCode === WORD_REFUSED) {
    return `The key is there with other limits than the ones given here. Replace its line in ~/.ssh/authorized_keys of the account ${user} on ${host}.`;
  }
  if (/\bcd: |can't cd to /.test(text)) {
    return `The account ${user} can't open the folder ${sourceFolder} on ${host}.${detail}`;
  }
  if (exitCode === NOT_RSYNC || report.problems.some((problem) => /is your shell clean/.test(problem))) {
    return `The account ${user} on ${host} answers with something else than the files. It needs a shell, one that prints nothing when a command is run.${detail}`;
  }
  return `The files could not be read from ${host}.${detail}`;
}
