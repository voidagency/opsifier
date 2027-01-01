import { createHash } from "node:crypto";
import {
  OUTSIDE_PROGRAM_PATH,
  OUTSIDE_STEP_END,
  OUTSIDE_TURN_PATH,
  type OutsideProgram,
  type OutsideStepName,
  outsideStepNames,
} from "@opsifier/contract";
import { COUNTER } from "../outside-logs/counter";
import type { Done } from "./exchange";

export type Steps = OutsideProgram["steps"];

export interface ProgramOf {
  /** The site it is for, as people call it, and its address. */
  name: string;
  host: string;
  /** Where the panel is reached from there, such as `https://panel.example.com`. */
  panelUrl: string;
  steps: Steps;
  /** Which versions it puts online, with `*` for anything. */
  versions: string;
  at: Date;
}

/**
 * How much of what a step says is sent: the end of it, which is where it says why it failed. What is counted has to
 * come whole, and each address that was asked about has numbers of its own for each day.
 */
export const mostSent = ({ logs }: Steps): number => (logs === null ? 60_000 : 600_000);

/** What the program says of a step it was stopped in the middle of, as when its server starts again. */
const INTERRUPTED = "The program was stopped in the middle of it.";

export const wasInterrupted = ({ exitCode, output }: Done): boolean =>
  exitCode === 255 && output.trimEnd().endsWith(INTERRUPTED);

const oneLine = (text: string): string => text.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").trim();

const stepText = (name: OutsideStepName, commands: string): string => `    ${name})
      cat <<'${OUTSIDE_STEP_END}'
${commands}
${OUTSIDE_STEP_END}
      ;;`;

const allOf = (sentences: ReadonlyArray<string | false>): string =>
  sentences.filter((one) => one !== false).join("\n");

/** What is said of each step, above all of them. */
const aboutSteps = ({ deliver, logs }: Steps): string =>
  allOf([
    deliver !== null &&
      `# What each step does, from the folder of this file. Those that change something find $VERSION, the version asked for,
# $PREVIOUS, the one that ran before, and $SAVED, the last line that "prepare" wrote. The first command that fails ends
# them, and so does a value that they were not given.`,
    logs !== null &&
      `# "logs" prints the access log${deliver === null ? ", from the folder of this file" : ""}. It finds $FROM and $UNTIL, the time it is asked about, such as
# 2026-12-31T00:00:00Z, and may print more than that.${deliver === null ? " The first command that fails ends it." : ""}`,
  ]);

/** What counts, for a program that reads the log. */
const COUNTING = `
# Counts what the lines of an access log say, for awk. Those lines go nowhere: they are neither written down nor sent.
# What is sent is numbers, and the addresses that were not found, without what follows their "?".
count='${COUNTER}'
`;

/** The words that say what to count. Nothing but `awk` reads them, and only to compare. */
const COUNTED_WORDS = `  from=$(of from) until=$(of until) marks=$(of marks) except=$(of except) agent=$(of agent) paths=$(of path)
  case $from$until in *[!0-9TZ:-]*) exit 1 ;; esac
  case $marks$except in *[!0-9\\ ]*) exit 1 ;; esac
  case $agent in *[!A-Za-z0-9\\ ._/+-]*) exit 1 ;; esac
  case $(printf '%s' "$paths" | tr -d '\\n') in *[!!-~]*) exit 1 ;; esac
`;

/** Runs a step, or counts what it prints. What a log command says of its errors can name visitors: it goes nowhere. */
const RUN = `
        sh -eu state/commands
        exit $?'`;
const RUN_OR_COUNT = `
        if [ "$1" != logs ]; then
          sh -eu state/commands
          exit $?
        fi
        exec 4>&1
        code=$({ { sh -eu state/commands 2>/dev/null 3>&- 4>&-; echo $? >&3; } |
          LC_ALL=C MARKS=$2 EXCEPT=$3 AGENT=$4 PATHS=$5 awk "$6" >&4 3>&-; } 3>&1)
        exit "$code"' sh "$name" "$marks" "$except" "$agent" "$paths" "$count"`;

/**
 * The program that runs on the site's own server. All that the panel can have it do is in here, for a person to read
 * before it goes there. It is kept as it was written, and not worked out again: a later version of the panel must not
 * find that every program out there has become another one.
 *
 * Plain `sh`, and a few tools any Linux has. What comes from the panel is a word and a value on each line, checked here
 * before anything is made of it: it can only name a version that is allowed or was seen here, what was saved here, and
 * what to count in the log. A program that puts nothing online, or counts nothing, has nothing of that in it.
 * A job is written down before it is begun, so that it is never done twice, and its outcome is kept until the panel
 * has heard it, in mind when the disk is full.
 */
export function programText({ name, host, panelUrl, steps, versions, at }: ProgramOf): string {
  if (!/^https?:\/\/[A-Za-z0-9.:[\]-]+$/.test(panelUrl)) {
    throw new Error(`${panelUrl} can't be written in a program.`);
  }
  const written = outsideStepNames.flatMap((step) => {
    // Going back is putting the version before there, unless it is said to be something else.
    const commands = steps[step] ?? (step === "back" ? steps.deliver : null);
    return commands === null ? [] : [stepText(step, commands)];
  });
  const delivers = steps.deliver !== null;
  const counts = steps.logs !== null;
  const does = [
    ...(delivers ? ["puts its new versions online"] : []),
    ...(counts ? ["counts what its access log says"] : []),
  ];
  const asked = [...(delivers ? ["a version"] : []), ...(counts ? ["the days to count"] : [])];
  return `#!/bin/sh
# ${oneLine(name)}, ${host}: ${does.join(" and ")}, for Opsifier.
#
# Once a minute, this asks ${panelUrl} whether there is something to do. The answer is the name of one of
# the steps below, and ${asked.join(" or ")}. No command ever comes from there, and nobody can come in this way.
#
# Written by Opsifier on ${at.toISOString().slice(0, 16).replace("T", " at ")} UTC. To change a step, change it in the panel and put the new
# file here: the panel asks nothing of a program that is not, to the letter, the one it wrote.

set -uf
# What this writes is for its account alone. What the steps make has the rights that account gives it.
mask=$(umask)
umask 077
PATH="\${PATH:-/usr/bin:/bin}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/sbin"
export PATH

panel='${panelUrl}${OUTSIDE_TURN_PATH}'

${
  delivers
    ? `# Which versions may be put online here.
may_deliver() {
  case $1 in
    ${versions}) return 0 ;;
  esac
  return 1
}`
    : `# Nothing is put online here.
may_deliver() {
  return 1
}`
}

${aboutSteps(steps)}
step() {
  case $1 in
${written.join("\n")}
    *) return 1 ;;
  esac
}

for tool in curl flock sha256sum timeout${counts ? " awk" : ""}; do
  command -v "$tool" >/dev/null 2>&1 || {
    echo "This needs $tool." >&2
    exit 69
  }
done
# Others of that name end what they are given, and not what that has started.
timeout --version >/dev/null 2>&1 || {
  echo "This needs the timeout of coreutils." >&2
  exit 69
}

self=$(basename "$0")
cd "$(dirname "$0")" || exit 1
digest=$(sha256sum <"$self" | cut -c 1-64)

# What this writes down for itself is apart from what the steps make.
mkdir -p state && cd state || exit 1

# One at a time: while this one is at work, the next leaves at once.
exec 9>lock
flock -n 9 || exit 0

# The checks below are about plain ASCII, whatever language this server speaks. The steps get theirs back.
language=\${LC_ALL-}
LC_ALL=C

# Tells this server from any other that would ask with the same key, be it a copy of this one.
who=$({ uname -n; pwd; cat /etc/machine-id /proc/sys/kernel/random/boot_id 2>/dev/null; } | sha256sum | cut -c 1-16)
known=$(cat known 2>/dev/null) || known=

# What the last job said, as much of it as is worth reading.
heard() {
  tail -c ${mostSent(steps)} all 2>/dev/null
}

# How that job ended and what it said, for as long as the panel has not heard it. Both are kept in mind, since there
# may be no room left to write them down, and what a step leaves running may go on talking.
ended='' said=''
if [ -e doing ]; then
  ended=$(cat result 2>/dev/null) said=$(heard)
  [ -n "$ended" ] || ended=255 said="\${said:+$said
}${INTERRUPTED}"
fi

# Says something in place of a step.
instead() {
  code=$1 said=$2
  { echo "$2" >all; } 2>/dev/null
}

# Whether a file has this line.
has() {
  grep -qxF -e "$2" "$1" 2>/dev/null
}

# Why the panel can't have this, if it can't. It names versions that are allowed or have run here, and what was saved
# here. Anything else is nothing it could know of.
refusal() {
  case $name in
    ${counts ? "current | logs" : "current"}) return ;;
    back) ;;
    *) may_deliver "$version" || {
      echo "$version is not a version that may be put online here."
      return
    } ;;
  esac
  for one in "$version" "$previous"; do
    may_deliver "$one" || has ran "$one" || {
      echo "$one never ran here."
      return
    }
  done
  [ -z "$saved" ] || has saves "$saved" || echo "$saved was not saved here."
}

# Writes down the last line of what a step said, which is how this knows later what has run and what was saved here.
remember() {
  line=$(printf '%s\\n' "$said" | sed -n -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e '/./h' -e '\${g;p;}')
  case $line in
    '' | *[!A-Za-z0-9._/@:+-]*) ;;
    *) has "$1" "$line" || { echo "$line" >>"$1"; } 2>/dev/null ;;
  esac
}

# Tells how the last job ended, if the panel has not heard it yet, and asks what is next.
ask() {
  printf '%s' "$said" | curl -q -sSf -m 60 -K ../key -H 'Content-Type: text/plain' --data-binary @- \\
    "$panel?digest=$digest&who=$who&known=$known&code=$ended" 9>&-
}

# One of the values that came with the answer.
of() {
  printf '%s\\n' "$answer" | sed -n "s/^$1 //p"
}
${counts ? COUNTING : ""}
work() {
  job=$(of do) name=$(of step) seconds=$(of seconds)
  version=$(of version) previous=$(of previous) saved=$(of saved)
  case $job in '' | *[!A-Za-z0-9_-]*) exit 1 ;; esac
  case $seconds in '' | *[!0-9]*) exit 1 ;; esac
  case $version$previous in *[!A-Za-z0-9._+-]*) exit 1 ;; esac
  case $version in [!A-Za-z0-9]*) exit 1 ;; esac
  case $previous in [!A-Za-z0-9]*) exit 1 ;; esac
  case $saved in *[!A-Za-z0-9._/@:+-]*) exit 1 ;; esac
${counts ? COUNTED_WORDS : ""}
  # It is written down before it is begun, and so that it stays if the power goes: nothing is done twice.
  known=$job
  if ! { rm -f result all && : >all && echo "$name" >doing && echo "$job" >known; } 2>/dev/null; then
    instead 73 'There is no room to write down what to do. Nothing of it was begun.'
    ended=$code
    return
  fi
  sync doing known 2>/dev/null

  code=0 began=$(date +%s)
  why=$(refusal)
  if [ -n "$why" ]; then
    instead 64 "Refused: $why"
  elif ! step "$name" >commands; then
    instead 64 'There is no such step here, or no room to write it down.'
  else
    # The next minute is kept out as long as the step is at work, even when somebody ends this program, and no longer:
    # what a step starts and leaves running doesn't count. When its time is up, all that it started is told to end,
    # and is ended 15 seconds later: nothing of it must be at work any more when the version before is put back.
    (
      umask "$mask"
      unset VERSION PREVIOUS SAVED${counts ? " FROM UNTIL" : ""}
      [ -z "$version" ] || export VERSION="$version"
      [ -z "$previous" ] || export PREVIOUS="$previous"
      [ -z "$saved" ] || export SAVED="$saved"${
        counts
          ? `
      [ -z "$from" ] || export FROM="$from"
      [ -z "$until" ] || export UNTIL="$until"`
          : ""
      }
      LC_ALL=$language timeout -k 15 "$seconds" sh -c '
        exec 9>&-
        trap "sleep 30" TERM
        cd ..${counts ? RUN_OR_COUNT : RUN}
    ) </dev/null >all 2>&1 || code=$?
    [ "$code" != 137 ] || [ $(($(date +%s) - began)) -lt "$seconds" ] || code=124
    said=$(heard)
  fi
  # Going back is refused to what isn't written down here, so nothing may begin that would have to come back to it.
  case $code$name in
    0current) remember ran || may_deliver "$line" || instead 73 'There is no room to write down which version runs.' ;;
    0prepare) remember saves || instead 73 'There is no room to write down what it saved.' ;;
  esac
  ended=$code
  # That goes before what a step said, whose last line has a meaning.
  { echo "$code" >result; } 2>/dev/null || said="There is no room left on the disk of this server.\${said:+
$said}"
}

tries=0
while :; do
  answer=$(ask) || answer=
  case $answer in
    'do '* | wait | rest)
      # Only the panel says that, and it has heard by now how the last job ended.
      ended='' said='' tries=0
      rm -f doing
      ;;
    *)
      # Nobody is there, or something that stands in front of the panel answered in its place. How a job ended is told
      # as soon as it can be. Otherwise, the next minute will do.
      tries=$((tries + 1))
      [ -n "$ended" ] && [ "$tries" -lt 120 ] || exit 1
      sleep 5
      continue
      ;;
  esac
  case $answer in
    wait) sleep 3 ;;
    rest) exit 0 ;;
    *) work ;;
  esac
done
`;
}

export const digestOf = (text: string): string => createHash("sha256").update(text).digest("hex");

/** The folder it goes in, under the home of the account that runs it. */
export const folderOf = (host: string): string => `.opsifier/${host}`;

/** Where a program is fetched from: the same panel as the one it asks, which may have moved since. */
export const sourceOf = (text: string): string =>
  (/^panel='([^']+)'$/m.exec(text)?.[1] ?? "").replace(OUTSIDE_TURN_PATH, OUTSIDE_PROGRAM_PATH);

/** The file that holds the key, as `curl` reads its options: a password on a command line is there for all to see. */
export const keyFile = (name: string, key: string): string =>
  `# Opsifier knows the program of ${oneLine(name)} by this. Keep it to yourself.\nheader = "Authorization: Bearer ${key}"\n`;
